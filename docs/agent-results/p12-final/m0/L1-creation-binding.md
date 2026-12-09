# GP-P12-FINAL M0 — Lane L1: receipt creation, cryptographic binding and verification (M2)

Read-only static reconciliation. Nothing was installed or run; every test result cited below is **recorded evidence,
not re-run**. "Main" = `origin/main` `ed1f19d1`. Line ranges are `<ref>:<path>:<lines>`.

## 1. Scope read

| Ref | Files read |
|---|---|
| `origin/main` ed1f19d1 | `packages/invoice-schema/src/receipts.ts` (+ `receipts.test.ts`, `sign.ts` domain, `json.ts` strict parser); `packages/ux-receipts/src/{types,canonical,digest,verify,address,parse,validate,disclose,render,index}.ts` + test names; `apps/web/src/lib/receipts.ts` (+ test names); `apps/web/src/components/ReceiptPanel.tsx` (+ 5 test files); `apps/web/src/views/{Pay,Scan}.tsx` receipt paths; `apps/web/src/lib/{scanClient,qrClassify}.ts` receipt parts; `apps/web/src/{AppShell,AppLean}.tsx`; `packages/chain-adapters/src/payments.ts` (claim verification); `packages/cli/src/commands/{receipt,reconcile}.ts`, `packages/cli/src/{receipt-create,receipt-parity}.test.ts`; `packages/ux-vault/src/reconciliation-portable.ts` receipt identity/restore; `apps/web/locales/en.json` receipt strings; `docs/remote/usability/specs/ux-receipts.md`; `THIRD_PARTY.md` |
| PR #898 `origin/feat/c10-signed-receipt-qualification-20261208` a8189721 (base = main) | diff of `invoice-schema/src/receipts.ts`, `ux-receipts/src/verify.ts`; new tests `receipts.c10-{boundary,fuzz,stress}.test.ts`, `verify.c10-{options,qualification}.test.ts`; `docs/handoffs/C10_RECEIPTS_20261208.md`, `c10-receipts-20261208/{boundary-red,boundary-green,schema-full,signed-fuzz,completion-audit}` |
| PR #900 `origin/feat/c10-signed-receipts` d3006d3d | docs only (3 files): `C10_ORDINARY_SIGNED_RECEIPTS_20261208.md`, `m1-assessment.json`, `ACTIVE_WORK.md`. No code. |
| PR #831 `origin/future/p12-selective-disclosure-isolated` 737bdbc5 | diffstat; `selective-disclosure/src/statements/stealthReceipt.ts` binding fields; consumer grep. Does not touch lane files. |
| PR #873 `origin/p12-durable-receipts` 080d22b3 | `ux-vault/src/reconciliation-portable.ts` receipt import verification only (cross-lane). Does not touch lane files. |
| PR #894 `origin/fix/audit-web-unowned-hardening` 706b9daf | diffstat: `qrClassify.ts` 2-line change, no receipt logic. Does not touch lane files. |

Three receipt formats exist and are kept distinct here:
**(S)** signed seller receipt (`invoice-schema/receipts.ts`, reachable); **(U)** unsigned digest receipt
(`@ghostpay/ux-receipts`, **dormant**: no workspace imports it, `git grep '@ghostpay/ux-receipts'` outside the package = empty;
no `ChainVerifier` implementation anywhere); **(L)** payer local receipt (`apps/web/src/lib/payExec.ts:354-369`, unsigned,
out of lane scope except as context).

**Reachability.** (S) creation: `AppLean.tsx:6` → `AppShell` `CORE_ORDER` includes `scan`/`pay`
(`AppShell.tsx:70,83-86`) → `Scan.tsx:675-677` renders `ReceiptPanel` only for `receipt==='verified'` matches. (S)
verification: `Pay.tsx:818-832` (file/QR import; QR routed by `qrClassify.ts:304-309`). CLI: `run.ts:11,39` registers
`receipt create|inspect|verify|export`; `reconcile.ts:239` archives. Lean hides the manual-digest mode
(`ReceiptPanel.tsx:181,298`; e2e `apps/web/e2e/receipt-lean.spec.ts:8-35`). (U) is unreachable from app and CLI.

## 2. Requirement matrix

Owner key: **main** = merged code; **PR #N** = open PR claims/changes it; **UNOWNED** = nobody claims the remaining work.

| ID | Requirement | Status | Evidence | Tests (recorded, not re-run) | Owner | Notes |
|---|---|---|---|---|---|---|
| R-a | Binds network / chainId | IMPLEMENTED_VERIFIED | main:invoice-schema/src/receipts.ts:22,84,148; web lib/receipts.ts:97; CLI receipt.ts:66,148 | receipts.test.ts:34,78; #898 receipts.c10-fuzz.test.ts:95-107,119-131 | main | (U) binds CAIP-2 `chain` only by digest, unsigned. |
| R-b | Binds asset / token identifier | IMPLEMENTED_VERIFIED | receipts.ts:26,87,149 (`native` or lowercase contract); web lib/receipts.ts:98-99; ReceiptPanel.tsx:198 | receipts.test.ts:37,47-48,79; lib/receipts.test.ts:122 | main | (U) identifies asset by **symbol only** (ux-receipts types.ts:18-23) → L1-F5. |
| R-c | Binds payment reference (txHash / log index / stealth address) | PARTIAL | receipts.ts:23-24,85-86,151-152; ReceiptPanel.tsx:196-197; CLI receipt.ts:100-101 | receipts.test.ts:35-36,80; receipt-parity.test.ts:46 | main (UNOWNED for log index) | txHash + stealth address signed; **log index / announcement id / block hash not bound**. P12 S1 statement binds `logIndex` (#831 stealthReceipt.ts:52-53,117) but is a separate dormant format. Practical ambiguity needs two router payments to one stealth address in one tx. |
| R-d | Binds invoice identifier / digest | IMPLEMENTED_VERIFIED | receipts.ts:21,83,147; web lib/receipts.ts:108; CLI receipt.ts:90,100 | receipts.test.ts:33,78; ReceiptPanel.invoice.test.tsx:54; receipt-create.test.ts:76 | main | Full build + CLI `--manual-invoice-digest` sign an unvalidated digest; the signed payload carries no bound/unbound flag (label is UI/CLI output only: ReceiptPanel.tsx:323, receipt.ts:105,110). |
| R-e | Issuer authority (signer key) + domain separation | IMPLEMENTED_VERIFIED | Domain `GhostPay/receipt/v1\n` receipts.ts:17,117 vs invoice `GhostPay.Invoice.v1\0` sign.ts:9; signer in payload :31,91-92; authority only via `bindReceiptToInvoice` invoice key or pinned key :154-164; creation key checks web lib/receipts.ts:93-94, ReceiptPanel.tsx:103,191; CLI receipt.ts:71-74 | receipts.test.ts:71-95; ReceiptPanel.test.tsx:35; receipt-parity.test.ts:59,80; receipt-create.test.ts:160 | main | `verifyReceipt` alone is self-certifying (any key) → CLI `verify` w/o `--invoice/--pin` and `qrClassify` say "valid" (L1-F7). All GhostPay domains are prefix-distinct (grep of `'GhostPay…'` constants). |
| R-f | Payment evidence | PARTIAL | Creation gate: scanClient.ts:43-48,753-756 + chain-adapters payments.ts:203-228 (router caller + Transfer match + finality); CLI receipt.ts:82-99 (fresh canonical finality). Receipt payload carries **no** block/finality evidence (receipts.ts:19-32); verifiers cannot re-check (Pay.tsx:822-832; CLI receipt.ts:179-183 `paymentVerified:false`) | lib/receipts.test.ts:117; receipt-create.test.ts:48,169,194 | main | By design a seller attestation, not proof. ReceiptPanel tests use a fixture `ScanMatch{receipt:'verified'}` (ReceiptPanel.invoice.test.tsx:34-38) — finality is asserted, not exercised, in UI tests. |
| R-g | Schema version | IMPLEMENTED_VERIFIED | receipts.ts:20,82; qrClassify.ts:306-307 | receipts.test.ts:33,64; qrClassify.test.ts:247 | main | |
| R-h | Disclosure commitments | MISSING | (S) payload has none (receipts.ts:19-32). (U) redacts by omission; digest covers revealed fields only (ux-receipts disclose.ts:154-199). P12 `selective-disclosure` does not reference `SignedReceipt` (grep empty on main and #831) and has no consumer. | — | UNOWNED (binding); P12 package = PR #831 | Not part of receipt v1. Any P12 linkage to signed receipts is new design work, not outstanding implementation. |
| R-i | Signature / proof context | IMPLEMENTED_VERIFIED | secp256k1 ECDSA over keccak256(domain ‖ canonical JSON), `prehash:false, lowS:true` receipts.ts:116-118,124,134 | receipts.test.ts:15-21 (fixed vector) | main | Vector is self-generated by the same library; no independent reference cross-check like invoice `independent.test.ts`. |
| P-1 | Prevents forgery | IMPLEMENTED_VERIFIED | receipts.ts:129-138,145,154-164 | receipts.test.ts:54-60,97-99; #898 fuzz :109-117; Pay.test.tsx:102-149 | main | Bound to invoice key / pin, not to seller identity (documented). |
| P-2 | Prevents field substitution | IMPLEMENTED_VERIFIED | all 9 payload fields signed (receipts.ts:64,117) | receipts.test.ts:58-59; #898 fuzz :95-107 (10,000 runs, seed 12610008) | main | |
| P-3 | Prevents cross-network replay | IMPLEMENTED_VERIFIED | chainId signed + bound receipts.ts:148 | receipts.test.ts:78; #898 fuzz :119-131 | main | |
| P-4 | Prevents cross-asset replay | IMPLEMENTED_VERIFIED | receipts.ts:149 | receipts.test.ts:79; #898 fuzz :119-131 | main | (U) is not protected (symbol only), dormant — L1-F5. |
| P-5 | Signature substitution / malleability (low-s) | IMPLEMENTED_UNDERTESTED | `lowS:true` on sign and verify receipts.ts:124,134; compact 128-hex only :60,133 | **No receipt high-s twin test** on main or #898 (grep `high-s|lowS|malleab` in tests finds only invoice sign.test.ts:103, independent.test.ts:108) | main; test UNOWNED | Matters because vault dedupe identity = signature (ux-vault reconciliation-portable.ts:422,693,1190). L1-F2. |
| P-6 | Prevents unauthorized issuance | IMPLEMENTED_VERIFIED | web: session signer must equal prop + invoice signer + meta-address (ReceiptPanel.tsx:103,191; lib/receipts.ts:93-94); CLI: authenticated keystore, ownership derivation (receipt.ts:71-81) | ReceiptPanel.test.tsx:35; ReceiptPanel.invoice.test.tsx:97; receipt-create.test.ts:160,206,251 | main | |
| P-7 | Malformed serialization | IMPLEMENTED_VERIFIED | strict JSON (dup keys, `__proto__`) json.ts:8,173; 64 KiB cap receipts.ts:63,169; exact key set :67-77 | receipts.test.ts:23-26,58-65; #898 fuzz :39-62 | main (+ #898 hardening) | Main `record()` accepts accessor / non-enumerable own props for in-process objects — L1-F1, fixed in #898. |
| P-8 | Ambiguous canonical encoding | IMPLEMENTED_VERIFIED | lowercase-only fields receipts.ts:94-96; sorted no-whitespace `canonicalize`; `AMOUNT` no leading zeros :61 | receipts.test.ts:38,47-52,54 (uppercase sig) | main | (U) accepts duplicate keys via `JSON.parse` (parse.ts:65) — L1-F6, dormant. |
| P-9 | Verification downgrade | IMPLEMENTED_VERIFIED | no unsigned fallback: Pay/CLI/qr use `parseVerifiedReceipt` only (Pay.tsx:818; receipt.ts:118; qrClassify.ts:167-169,308) | qrClassify.test.ts:187-188 | main | Cross-lane: backup-restored archived receipts are **not** signature-checked on main (ux-vault reconciliation-portable.ts:564-579); fixed in PR #873 :437-443. |
| P-10 | Unsupported-version acceptance | IMPLEMENTED_VERIFIED | receipts.ts:82; qrClassify.ts:306-307 | receipts.test.ts:33,64; qrClassify.test.ts:247 | main | (U) also strict `v===1` (parse.ts:85). |
| V-1 | Verify output never treats a valid signature alone as payment proof (types + UI wording) | IMPLEMENTED_VERIFIED | Types: `verifyReceipt` boolean, `BoundReceipt{receipt,signerMatch}` (receipts.ts:51-54) — no payment field. CLI JSON `paymentVerified:false`, `receiptIsPaymentProof:false` (receipt.ts:105-106,125,179-183). UI: en.json:1040,1051,1545,1568,1574,1588 | Pay.test.tsx:102-149 (asserts "does not independently prove an on-chain payment"); ReceiptPanel.i18n.test.tsx:42; receipt-parity.test.ts:16 | main | `receipt.paymentHeading` = "GhostPay payment receipt" is followed by the attestation caveat (ReceiptPanel.tsx:316-317). |
| V-2 | Verify output distinguishes signature authenticity from settlement/finality (pending/confirmed/unknown) | PARTIAL | (S) has no settlement state at verification; only implicit "not checked" (CLI receipt.ts:183; Pay notice Pay.tsx:1490-1494). (U) has `confirmed/unconfirmed/not_found/unavailable/tx_exists_only` (ux-receipts verify.ts:30-40) but is dormant and over-reports `chain_confirmed` (L1-F5). | ux-receipts receipt.test.ts:303-361; verify.lookup-boundary.test.ts:41 | main; (S) settlement check UNOWNED | No reachable path gives a receipt holder a pending/confirmed/unknown status; honest but incomplete. |
| D-1 | Only approved primitives / deps | IMPLEMENTED_VERIFIED | `@noble/curves`/`@noble/hashes` 2.4.0 exact (invoice-schema package.json:25-26; THIRD_PARTY.md:124, ADR-0004 note :19); ux-receipts: no runtime deps, WebCrypto SHA-256 (digest.ts:5-10) | static manifest check | main | |
| Q-1 | Signed-receipt snapshot/accessor boundary qualification | AWAITING_QUALIFICATION | #898 receipts.ts:71-95,140-196 | #898 boundary-green.txt (72 passed), schema-full.txt (864 passed, 97.93% stmts), signed-fuzz.txt (10 passed) | PR #898 | #898 completion-audit.md:83-107: WebKit/Chromium native QA, independent review, hosted CI and integration lease still open. |

## 3. Named prior issues

| Issue | Main | PR heads | Evidence |
|---|---|---|---|
| C10 signed-receipt accessor/TOCTOU (verify reads once, bind/export re-read caller object) | STILL-PRESENT | RESOLVED-IN-PR #898 | main receipts.ts:67-77,145-152,179-180; #898 receipts.ts:71-95,150-158,172-196; red evidence #898 `c10-receipts-20261208/boundary-red.txt` (23 failing on main) → `boundary-green.txt` |
| Non-boolean truthy `invoiceSignatureValid` accepted | STILL-PRESENT (in-process only) | RESOLVED-IN-PR #898 | main receipts.ts:162; #898 receipts.ts:192; #898 boundary test :67 |
| Explicit trusted key must not fall back to invoice key | RESOLVED-ON-MAIN | — | receipts.ts:154-161; receipts.test.ts:87-95 |
| RCPT-L2 unsigned lookup accessors read once | RESOLVED-ON-MAIN | — | ux-receipts verify.ts:147-160; verify.accessor-boundary.test.ts:56,84 |
| Unsigned receipt snapshot across async lookup | RESOLVED-ON-MAIN | — | ux-receipts verify.ts:85-93; verify.receipt-snapshot.test.ts:23-99 |
| Unsigned verifier options (`nowMs`, `maxSkewMs`, `verifier`) read after `await` | STILL-PRESENT (dormant) | RESOLVED-IN-PR #898 | main verify.ts:96-101,115; #898 verify.ts:65-76,108-110,131; verify.c10-options.test.ts:14-103 |
| `PUBKEY` regex accepts non-02/03 prefixes for `trustedSignerPublicKey` (PR #900 note) | STILL-PRESENT | STILL-PRESENT in #898 | receipts.ts:59,156. No security impact: a pin must equal an already curve-validated signer (:92,159); only error code differs (SIGNER_MISMATCH vs TRUSTED_KEY). |
| ux-receipts C10-D5/D6/D7/D9 (dup keys, >uint256, lone surrogates, accessors) | STILL-PRESENT (dormant) | claimed by PR #900, no code at d3006d3d | parse.ts:61-69; validate.ts:32-34; #900 handoff :48-53 |
| Seller cannot issue a bound receipt after invoice expiry even for on-time payment | STILL-PRESENT | claimed by PR #886 per #898/#900 handoffs (ref not fetched; unverified) | L1-F3 |
| Backup-restored archived receipts not signature-verified | STILL-PRESENT | RESOLVED-IN-PR #873 | main ux-vault reconciliation-portable.ts:564-579 (format only); #873 :437-443 `assertImportedReceipts`. Cross-lane (persistence). |

## 4. Findings

| ID | Severity | Confidence | Location | Failure scenario | Suggested fix | Owner of the path |
|---|---|---|---|---|---|---|
| L1-F1 | low | CONFIRMED (code path traced; red test recorded on main by #898) | main:packages/invoice-schema/src/receipts.ts:67-77,129-152,178-180 | In-process caller passes an object whose `invoiceDigest` getter returns signed digest A on the read inside `verifyReceipt` (:132) and invoice B's digest on the re-read at :147 → `bindReceiptToInvoice` returns `signerMatch` for invoice B, whose digest was never signed. Same pattern lets `receiptJson` export a non-enumerable field set that no longer verifies. **Not reachable from untrusted text**: `parseVerifiedReceipt` → `parseStrictJson` yields plain data, and every production caller (Pay.tsx:818-822, ReceiptPanel.tsx:193-202, receipt.ts:100-103,161, ux-vault :1186) passes plain data. | Merge PR #898 (descriptor snapshot, frozen verified copy, `record(binding)`). | PR #898 |
| L1-F2 | low | CONFIRMED (test gap); impact SUSPECTED | main:receipts.ts:124,134; tests receipts.test.ts:54-56 | No regression test computes the `s' = n − s` twin of the vector signature. If `lowS:true` were dropped from verify (e.g. to accept externally produced signatures), the twin would verify; because the archive dedupes by `signature` (ux-vault reconciliation-portable.ts:422,693,1190), the same receipt could be archived twice and later treated as two receipts. Today the code rejects it. | Add to `receipts.test.ts` (or a #898 `receipts.c10*` file): replace the vector signature's `s` half with `n − s` (secp256k1 group order) and assert `verifyReceipt`=false, `parseVerifiedReceipt` throws MALFORMED, `bindReceiptToInvoice` throws SIGNATURE. | Path claimed by PR #898; task UNOWNED |
| L1-F3 | medium | CONFIRMED (code path traced) | main:apps/web/src/lib/receipts.ts:95 (called from ReceiptPanel.tsx:161,192 with `Date.now()`); main:packages/cli/src/commands/receipt.ts:53-59,97,102 | Fixed-token invoice with `expiresAt=T`; payer's router payment is final at `T−120 s`; seller scans at `T+600 s` → `receipt.validation.invoiceExpired`. In the lean build the manual mode is hidden (ReceiptPanel.tsx:181,298), so no receipt can be issued for an on-time payment; CLI `--invoice` fails `INVOICE_EXPIRED` and only the unmatched manual digest remains. Tests pin this behaviour (lib/receipts.test.ts:110; ReceiptPanel.invoice.test.tsx:87; receipt-create.test.ts:239). | Compare expiry to the verified payment's canonical block timestamp (finalized block), still refusing payments mined after expiry; keep a re-check immediately before signing. Needs owner approval of the semantics. | PR #886 per handoffs (unverified); otherwise main/UNOWNED |
| L1-F4 | low | CONFIRMED | main:apps/web/src/views/Pay.tsx:822-832,1490-1494 | Payer reopens the invoice in a new session (no in-session `result`/`built`), imports a seller receipt issued for a different payment of the same invoice → OK notice "Receipt matches this invoice"; the receipt's `txHash`/`stealthAddress`/`issuedAt` are neither compared nor displayed, and the intro's conditional sentence (en.json:1040) does not say the transaction was not checked. Wording stays honest ("not independent payment proof") but the payer cannot tell which payment is attested. | Show `receipt.txHash`, `stealthAddress`, `issuedAt` in the bound notice and add an explicit "transaction not compared" line when the binding omits them. | main path; Pay.tsx claimed by PR #886/#885 per handoffs |
| L1-F5 | low (dormant; high if wired) | CONFIRMED | main:packages/ux-receipts/src/verify.ts:177-186; types.ts:18-23; spec docs/remote/usability/specs/ux-receipts.md:21 | Fabricated unsigned receipt revealing `chain`, `txHash` of any confirmed tx from sender S, `sender:S`, `amount:"1000000000000"`, `asset:{symbol:"USDC"}`, `recipient:R`; an injected verifier reporting `{confirmed:true, sender:S}` only → `verdict:'chain_confirmed'` with `matched:['sender']`; amount and recipient never corroborated (existing test ux-receipts receipt.test.ts:315-326 exercises a sender-only match). A verifier reporting `assetSymbol:"USDC"` for a look-alike token at another contract also "matches". Unreachable today (no consumer, no `ChainVerifier` implementation). | Require every revealed comparable field to be corroborated for `chain_confirmed` (else a distinct partial status); add token contract address to `AssetInfo`/`ChainFacts`; update the spec. | UNOWNED (verify.ts claimed by PR #898 for snapshot only) |
| L1-F6 | low (dormant) | CONFIRMED | main:packages/ux-receipts/src/parse.ts:61-69; validate.ts:32-34 | `{"amount":"1",…,"amount":"1500000",…}` parses last-wins; digest recomputed over `1500000` → `self_consistent_unverified` while a human reading the raw text sees `1`. `amount` of 78 nines (> 2^256−1) is accepted. | Use `parseStrictJson`, byte-length cap, uint256 bound. | PR #900 (claimed C10-D5/D6; docs only) |
| L1-F7 | low | CONFIRMED | main:packages/cli/src/commands/receipt.ts:130-135,179-183; apps/web/src/lib/qrClassify.ts:308 | Attacker generates a fresh key, signs a receipt naming the victim's `txHash`, and sends it; `ghostpay receipt verify --in r.json` prints "Receipt signature: valid" (JSON `signerPinned:false`, `invoiceBound:false`). The human text does not say the signer is unauthenticated; QR classifier labels it `validated:true` (Pay then still requires binding). | Add a human-readable line "Signer not pinned or invoice-bound: any key can produce a valid signature" when neither `--pin` nor `--invoice` is given. | main; UNOWNED |

No critical or high findings on the reachable signed-receipt path.

## 5. Remaining tasks

### Unowned (concrete, executable)

1. **High-s regression test** (L1-F2): add a test for `packages/invoice-schema/src/receipts.ts` that derives the high-s twin of
   the fixed vector at `receipts.test.ts:11` and asserts rejection by `verifyReceipt`, `parseVerifiedReceipt`,
   `bindReceiptToInvoice` and `receiptJson`. Coordinate with PR #898, which claims `receipts.ts` and `receipts.c10*`.
2. **CLI unauthenticated-signer wording** (L1-F7): `packages/cli/src/commands/receipt.ts:183` human output, plus a
   `receipt-parity.test.ts` case for a valid receipt signed by an unrelated key with no `--pin/--invoice`.
3. **ux-receipts corroboration semantics** (L1-F5): `packages/ux-receipts/src/verify.ts:171-186`, `types.ts:18-23`,
   spec `docs/remote/usability/specs/ux-receipts.md:21`. Only before (U) is wired to any app; today it is dormant.
4. **Settlement status for signed receipts** (V-2): optional read-only lookup that reports `pending/confirmed/unknown`
   for `(chainId, txHash, stealthAddress, asset, amount)` beside the signature result, in Pay and `ghostpay receipt
   verify --online`. This is a design decision for the owner, not a defect: current output is honest (`paymentVerified:false`).
5. **Log-index / announcement binding** (R-c): decide whether receipt v2 should sign the announcement log index or block
   hash. It would need a new version and domain; v1 must stay as is.

### Belonging to an existing owner

- PR #898: land signed-receipt snapshot/accessor and unsigned option-snapshot fixes (L1-F1). Status AWAITING_QUALIFICATION
  per its `completion-audit.md:83-107` (native QA, independent review, CI, integration lease).
- PR #900: ux-receipts parse/validate/canonical defects C10-D5/D6/D7/D9 (L1-F6). It currently contains docs only.
- PR #886 (per handoffs; ref not available here): expiry-at-payment-time semantics for seller issuance (L1-F3) and
  Pay receipt display (L1-F4, Pay.tsx shared with #885).
- PR #873: signature verification of backup-restored archived receipts (cross-lane; resolved in its head 080d22b3).
- PR #831: any P12 statement linkage to signed receipts (R-h). It is dormant; nothing outstanding for v1.
