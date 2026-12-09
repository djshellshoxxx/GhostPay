# R3: ordinary signed receipts, binding and verification review (GP-P12-FINAL / M5)

Independent, read-only review. AI-assisted, not a professional audit. The reviewer did not write the code. Only this
report was written to the repository; every probe lives in the session scratchpad.

## 1. Scope and refs

| Ref | What was read or run |
|---|---|
| main `origin/main` be9367ba | `packages/invoice-schema/src/receipts.ts` (+ `sign.ts`, `json.ts`, `merchantProfile.ts` domains), `apps/web/src/lib/receipts.ts`, `apps/web/src/views/Pay.tsx` receipt import and notice, `apps/web/src/components/ReceiptPanel.tsx` issuance and print, `apps/web/src/components/ReconciliationLedger.tsx` archive list, `apps/web/src/lib/{qrClassify,qrKinds,scanClient}.ts` receipt parts, `apps/web/locales/en.json` receipt strings, `apps/web/src/styles/print.css`, `packages/cli/src/commands/{receipt,reconcile,qr}.ts`, `packages/ux-vault/src/reconciliation-portable.ts` receipt validation, tests of all of these |
| PR #898 `origin/feat/c10-signed-receipt-qualification-20261208` 1c2d56f4 | `receipts.ts` diff (blob 7e3a2d34, the qualified codec), `receipts.c10-{boundary,fuzz,stress}.test.ts`, `docs/handoffs/c10-receipts-20261208/final-validation.md`. #898 changes no web, CLI or vault file. |
| PR #873 `origin/p12-durable-receipts` 080d22b3 (built copy `.p12f-wt/873`) | `assertImportedReceipts`, `receiptPayment`, `validateArchivedReceipt`; `ReconciliationLedger.tsx:853` (unchanged) |
| Checkout HEAD (PR #903, moving: a2e7157f9 then 3a843ab30) | Production files in scope are identical to main (`git diff origin/main HEAD` touches only unrelated sweep strings and M4 test files), so tests and probes run in this checkout exercise main. |

Prior findings P12F-001..017 and the M0 lane reports (`m0/L1-creation-binding*.md`, `m0/L5-privacy-leakage*.md`) were read
first and are not re-reported. R3-02 and R3-03 add new evidence to P12F-001 and P12F-014.

### Runs

| Run | Result |
|---|---|
| main `packages/invoice-schema`: `npx vitest run src/receipts.test.ts --coverage=false` | 48/48 pass |
| main `apps/web`: `npx vitest run src/lib/receipts.test.ts --coverage=false` | 11/11 pass |
| main `packages/cli`: `npx vitest run src/receipt-create.test.ts src/receipt-parity.test.ts --coverage=false` | 67/67 pass |
| #898: `git archive` of `packages/invoice-schema` at 1c2d56f4 into the scratchpad (root `node_modules`, #898 `tsconfig.base.json`); `vitest run src/receipts.test.ts src/receipts.c10-{boundary,fuzz,stress}.test.ts --coverage=false` | 86/86 pass (fuzz 10 campaigns x 10,000 cases) |
| Probe `scratchpad/r3/probe.mjs` against main `dist/receipts.js` and #898 `receipts.ts` transpiled with `tsc` (imports pinned to the same noble 2.4.0) | outputs `scratchpad/r3/main.out`, `c10.out`; the only differences are the two #898 hardening rows in section 2, row 16 |
| Probe `scratchpad/r3/probe-issuedat.mjs` and `probe-foreign.mjs` against `packages/ux-vault/dist` of main and `.p12f-wt/873` | see R3-01, R3-02 |
| Component probe `scratchpad/r3/web/ledger-issuedat.r3.test.tsx` (scratch vitest config over `apps/web/vite.config.ts`, real `ReconciliationLedger`, real vault, mocked vault factory only as in `ReconciliationLedger.invoices.test.tsx`) | 2/2: ordinary receipt renders with delete control; out-of-range `issuedAt` renders `RangeError: Invalid time value` in the boundary and no delete/clear control |
| Built CLI `packages/cli/dist/bin.js receipt export / verify / inspect` on scratch receipts | see R3-04; far-future `issuedAt` receipt prints "Receipt signature: valid" |

Coverage thresholds were not re-checked. No anvil, browser or network run was needed for this scope.

## 2. Requirement trace

File:line are at main be9367ba unless marked #898 (1c2d56f4) or #873 (080d22b3). `receipts.ts` = `packages/invoice-schema/src/receipts.ts`.

| # | Requirement | Production implementation | Reachable path | Tests: real or mocked? | Result |
|---|---|---|---|---|---|
| 1 | Signature binds chainId | field `:22`, validated `:84`, in canonical payload `:111-118` | ReceiptPanel `:195`, CLI create `:100`; checked by Pay `:824`, CLI verify `:148,162` | real (`receipts.test.ts:34,78`; #898 fuzz `:95-107,119-131`); probe: mutating chainId invalidates, `bind chainId=1` gives `RECEIPT_CHAIN_MISMATCH` | holds |
| 2 | Binds asset / token | `:26,87` (`native` or lowercase address), lowercase-only `:95`; bind `:149` | web lib `:98-99`; Pay binds `invoice.token` (schema forces lowercase, `schema.ts:114`) | real; probe `bind asset=token` gives `RECEIPT_ASSET_MISMATCH` | holds |
| 3 | Binds txHash | `:23,85`; bind optional `:151` | signed always; Pay compares only with an in-session `result` (`Pay.tsx:830`) | real | signature holds; comparison optional, see R3-03 and P12F-014 |
| 4 | Binds stealthAddress | `:24,86`; bind optional `:152` | Pay compares only with an in-session `built` (`Pay.tsx:831`) | real | as row 3 |
| 5 | Binds invoiceDigest | `:21,83`; bind `:147` | bound mode: web lib `:108`, CLI `:90`; manual digest mode signs an unchecked digest, payload has no bound/unbound flag (known, L1 R-d) | real | holds |
| 6 | Binds amount | `:28,88-89` (no leading zero, <= 2^256-1); bind exact string `:150` | seller-net amount, same formula at issuance (web lib `:101-103`, CLI `:20-24`) and in Pay (`chain-adapters/src/adapter.ts:186-200`) | real | holds; semantics residual in section 4 |
| 7 | Binds signer key; signer authority | key inside signed payload `:31,91-92`; verify uses that key `:134`; authority only through `bindReceiptToInvoice` invoice key (valid invoice signature) or an explicit pin `:154-164` | Pay `:822-832`, CLI verify `:135,161-168` | real; probe: attacker signature over a payload naming the victim key is rejected; attacker self-signed receipt verifies but bind gives `SIGNER_MISMATCH` | holds. `verifyReceipt` alone is self-certifying (known L1-F7) |
| 8 | Binds issuedAt; plausible range | signed `:30`; validation only `Number.isSafeInteger && > 0` `:90` (#898 `:114`) | displayed by ReceiptPanel `:324` (own receipts) and ReconciliationLedger `:853` (archived and imported receipts) | no test of an upper bound; probe: `issuedAt = 2^53-1` and `= 1` both verify and bind | **R3-01** |
| 9 | Version; no unsupported-version acceptance or downgrade | `version: 1` in payload `:20,82` (strict `=== 1`), domain `GhostPay/receipt/v1\n` `:17` | QR classifier reports `unsupported-version` (`qrClassify.ts:304-308`); Pay, CLI, vault use the same validator | real; probe: version 0, 2, `"1"`, `true`, `null`, missing, and an honest v2-domain signature all rejected | holds |
| 10 | Domain separation | keccak256(`GhostPay/receipt/v1\n` + canonical JSON) `:116-118`; invoice `GhostPay.Invoice.v1\0` (`sign.ts:9,44-46`), merchant profile `GhostPay.MerchantProfile.v1\0` (`merchantProfile.ts:9,67-69`); prefixes differ at byte 8 | same dedicated signing key signs all three | real (fixed vector `receipts.test.ts:15-21`) | holds |
| 11 | Canonical encoding unambiguous | lowercase hex only `:94-96`; strict JSON (no duplicate keys, floats, leading zeros, `__proto__`) `json.ts:7,145`; sorted canonicalize | `parseVerifiedReceipt` `:168-175` | real; probe: whitespace, key order and `0` escapes parse to the same canonical bytes and signature; `84532.0`, `01800000000`, `NATIVE`, uppercase key or signature rejected | holds; export wording R3-04 |
| 12 | Signature malleability | `lowS: true` on sign and verify `:124,134`; 128 lowercase hex only `:60,133` | all verify paths | probe: high-s twin is valid under `lowS:false` but rejected (`verifyReceipt` false, `parseVerifiedReceipt` MALFORMED); `r=n`, `r+n`, `s=0`, `0x` prefix, 65-byte form rejected. No committed high-s test on main or #898 (known L1-F2 nit) | holds |
| 13 | Signature or field substitution | all nine payload fields signed | — | probe: each field changed to another canonical value invalidates the signature on both refs | holds |
| 14 | Cross-network replay | chainId signed and compared | Pay, CLI verify | real + probe | holds |
| 15 | Cross-asset replay | asset signed and compared | Pay, CLI verify | real + probe | holds |
| 16 | Snapshot / accessor boundary | main re-reads the caller object after verification (`:145-147`; in-process only, known L1-F1); #898 snapshots own data properties once (`:71-101`, `:156-167`) and records the binding strictly (`:181`, `=== true` at `:198`) | no production caller passes a hostile object | #898 boundary tests (real) | main: known hardening gap; #898: probe confirms `invoiceSignatureValid: 1` now `SIGNER_MISMATCH` and an extra binding key now `SCHEMA` |
| 17 | No UI/CLI path presents a valid signature as payment, settlement or finality | Pay notice `en.json:1053-1055`; CLI `paymentVerified:false`, `receiptIsPaymentProof:false` (`receipt.ts:105-110,125,179-183,193`); ledger `en.json:1856`; ADR-0026 `:206-220`; printed receipt keeps the attestation line (`ReceiptPanel.tsx:316-317`, `print.css:32-34` hides only actions, JSON, fields) | all | `Pay.test.tsx:102-149` asserts the caveat | holds; wording residues R3-03 (help text overstates binding), R3-05 ("PROOF" QR label) |
| 18 | Verification performs no network lookup | invoice-schema is pure; Pay import `:788-847` reads the file or camera text and binds locally; CLI `verify`/`inspect`/`export` have no RPC options (`receipt.ts:202-210`); QR classify is local | — | probe: 0 `fetch` calls during parse, verify and bind on both refs; #898 fuzz asserts no fetch (`receipts.c10-fuzz.test.ts:30-35`) | holds. Seller-side creation reads RPC by design (CLI `--online`, web scan) |
| 19 | Web issuance only for an owned, final, exactly matching router payment | `apps/web/src/lib/receipts.ts:90-117` (valid invoice signature, signer = session, meta-address, expiry, `receipt === 'verified'` = finality per `scanClient.ts:44,753-756`, chain, asset, fixed amount, full recipient derivation); re-checked at signing and bound after signing `ReceiptPanel.tsx:177-212` | Scan → ReceiptPanel (`Scan.tsx:676`) | lib tests real, no mocks; ReceiptPanel tests use a fixture `verified` match, so finality is asserted, not exercised (known L1 R-f) | holds; wall-clock expiry is P12F-002 |
| 20 | CLI issuance | `receipt.ts:27-114`: `--approve`, `--online`, invoice signature, expiry, ownership derivation with `ignoreViewTag`, fresh canonical finality, input re-read, post-sign bind | `ghostpay receipt create` | `receipt-create.test.ts` uses a simulated RPC world with real crypto (67/67 with parity) | holds |
| 21 | Archive and import accept only valid receipts of this seller | main `validateArchivedReceipt` checks shape and chain scope only (`reconciliation-portable.ts:565-581`, P12F-001); #873 adds `assertImportedReceipts` = self-certifying `verifyReceipt` (`:441-443`), no signer check, no `issuedAt` range | ledger backup import (`ReconciliationLedger.tsx:625-646`), CLI `reconcile` import | M4/M6 tests cover invalid signatures; none cover a foreign valid signer or an out-of-range time | **R3-01, R3-02** |
| 22 | Payment reference fully identified | txHash + stealthAddress signed; log index, block hash, router or deployment manifest not signed | — | — | known PARTIAL (L1 R-c); residual |

## 3. Findings

No critical, high or medium finding. R3-01 is new; R3-02 and R3-03 are new evidence on P12F-001 and P12F-014; R3-04 and R3-05 are wording.

| ID | Severity | Confidence | Location | Scenario (input → wrong outcome) | Suggested fix | Owner |
|---|---|---|---|---|---|---|
| R3-01 | low | CONFIRMED (component render + vault probes, main and #873) | main `receipts.ts:90` and #898 `receipts.ts:114` (no upper bound); `apps/web/src/components/ReconciliationLedger.tsx:853` (main and #873, unguarded `toISOString`); vault accepts it: main `reconciliation-portable.ts:565-581`, #873 `:441-443` | A holder of the seller's viewing key (the P12F-001 precondition) signs a receipt with any key of their own, `chainId` = the vault scope and `issuedAt = 9_000_000_000_000` (inside the safe-integer range, beyond the 8.64e15 ms Date range), seals it in a reconciliation backup and gets the seller to import it. `verifyReceipt`, `parseVerifiedReceipt`, CLI `receipt verify` and both vault import checks accept it (probe: "backup import: ACCEPTED" on main and #873). Each time the seller unlocks that vault, `new Date(issuedAt * 1000).toISOString()` throws `RangeError: Invalid time value` during render (component probe), so the Scan view's ErrorBoundary (`AppShell.tsx:478`) replaces the view. Delete, clear, receipt export and encrypted-backup export sit in the same subtree, so the web app offers no recovery short of clearing site data. Every other stored timestamp is bounded (`reconciliation-portable.ts:224,279,296-297,578`); `issuedAt` is the only one that is not. Neither #898 nor #873 fixes it. | Bound `issuedAt` in `validateReceiptPayload` (`issuedAt * 1000 <= 8_640_000_000_000_000`, code `ISSUE_TIME`) so the signature check fails closed everywhere. Also render archived times defensively. Add a regression: a valid self-signed receipt with an out-of-range `issuedAt` is refused by verify, archive and backup import. | `receipts.ts` path: PR #898 (holds the file); vault and ledger: #873 / lead |
| R3-02 | info | CONFIRMED (probe, main and #873) | #873 `reconciliation-portable.ts:441-443` (signature only), `:429-435` (comment acknowledges foreign-signer imports); `ReconciliationLedger.tsx:847-854` (signer not shown); `en.json:1856` ("Receipts you issued") | A backup carrying a receipt validly signed by an unrelated key is imported on #873 as on main (probe: signer is the attacker key, not the seller's; import ACCEPTED). The ledger lists it under "Receipts you issued" without a signer, and "Export archived receipts" includes it among the seller's "original digital receipts". The ledger's next action for P12F-001 (merge #873) therefore resolves only the invalid-signature half. Record-keeping only; no payment decision reads receipts (ADR-0026 Decision 7). | At preview or activation, compare each imported receipt's signer with the session signer (web `getSessionPublic().signerPublicKey`, CLI `op.seller.signer`) and refuse or label foreign receipts; show the signer key in the archive card. Update the P12F-001 status. | #873 / lead (batch 3) |
| R3-03 | info | CONFIRMED (code + existing test) | `apps/web/locales/en.json:2221` (`help.receiptFile`), rendered at `Pay.tsx:1467`; logic `Pay.tsx:830-831` | The help text says verification checks "exact invoice, chain, asset, amount and recipient binding when the required invoice context is available". In a new session the invoice context is available, but `txHash` and `stealthAddress` are compared only when this page holds the payer's own `result` or `built` payment. `Pay.test.tsx:102-128` shows this: a receipt naming an arbitrary tx `0xaaaa…` and recipient `0xbbbb…` is accepted with "The signature matches the valid invoice-signing key" when no payment exists in the session. P12F-014 judged the receipt text accurate from `pay.receipt.intro` and the match strings; this help string is not. | Reword to "…chain, asset and seller amount, plus the transaction and one-time address only if this page has your payment", and implement the P12F-014 display. | Pay.tsx owner per P12F-014 (#886/#885 per handoffs) |
| R3-04 | info (nit) | CONFIRMED (CLI run) | `packages/cli/src/commands/receipt.ts:187-194` (message `:193`); `reconcile.ts:255` | `ghostpay receipt export --in noncanon.json --out exported.json` on a valid receipt with whitespace and a `0` escape prints "Exported original signed receipt." but writes the canonical re-serialization (`cmp`: exported != input, == canonical). The signature and meaning are unchanged; only "original" is wrong next to the "preserve the original file" advice. | Say "Exported the canonical signed receipt (same signature)". | CLI (main) |
| R3-05 | info (wording) | CONFIRMED (code) | `apps/web/src/components/ReceiptPanel.tsx:340` (`QrFrame kind="proof"`); `apps/web/src/lib/qrKinds.ts:99-107,216`; `en.json:2190-2192` | A seller receipt QR is framed with the badge "PROOF" (purple, check-doc icon, printed by default) and examples "Receipts, proof of payment, …". The explanation underneath qualifies it ("does not independently prove payment"), but a printed or photographed receipt carries a large "PROOF" label that the rest of the product avoids. | Rename the category label (for example "SIGNED") or give seller receipts their own kind; drop "proof of payment" from the shared examples. | web UI wording owner (UNOWNED) |

Refuted during this review (not findings): cross-protocol collision with invoice or merchant-profile signatures (distinct
prefixes and keccak preimages that start with `G`); downgrade to an unsigned or v2 receipt (no such path); stale
"matches" notice after a later payment (cleared by `Pay.tsx:693-695` on `ctx`, `built`, `result` changes);
case-sensitive asset mismatch between CLI create and the invoice (the schema forces lowercase, `schema.ts:114`).

## 4. Residual risks (known or accepted, not new findings)

- `verifyReceipt` is self-certifying: any key yields "Receipt signature: valid" unless `--pin` or `--invoice` is given (L1-F7, wording nit).
- Receipts are bearer attestations with no payer binding (deliberate for privacy). Anyone holding one can present it; for a multi-use invoice another payer's receipt "matches" in a new session (P12F-014).
- `issuedAt` is seller-asserted. Nothing compares it with the block time, so receipts can be back- or future-dated within the range that R3-01 would bound.
- Not signed: log index, block hash, router address, deployment manifest digest. Two router payments to the same one-time address in one transaction get indistinguishable receipts, and a verifier cannot tell which deployment the seller checked (L1 R-c).
- The payload has no bound/manual flag; a manual-digest receipt looks the same as an invoice-bound one (L1 R-d).
- `amountMinorUnits` is the seller-net amount after the router fee, not what the payer sent. UI and CLI say "seller amount"; external readers of the JSON may not.
- For fiat-quote invoices Pay compares the receipt with the current quote's net amount, so an honest receipt usually shows a mismatch (availability only).
- No finality or settlement state exists at verification; the receipt carries no block evidence (ADR-0026, L1 V-2).
- Linkability through the signer key, txHash and one-time address, exact `issuedAt` (P12F-017).
- The only receipt test vector is self-generated by the same library; there is no independent cross-check like the invoice `independent.test.ts` (L1 R-i). No committed high-s twin test (L1-F2).
- #898 qualification still open per its `final-validation.md`: WebKit has two unchanged CSP failures, hosted CI and main integration are held. The web, CLI and vault consumers were not re-run against the #898 codec here; this review relies on #898's recorded consumer runs for that.

## 5. Verdict

**Acceptable with one low finding.** On main and #898 the receipt signature binds all nine payload fields (version,
invoiceDigest, chainId, txHash, stealthAddress, asset, amountMinorUnits, issuedAt, signerPublicKey) under a distinct
`GhostPay/receipt/v1\n` domain. Probes found no forgery, field or signer substitution, malleable twin, canonical
ambiguity, cross-network or cross-asset replay, or version downgrade. Verification performs no network lookup. No UI
or CLI path presents a valid signature as payment, settlement or finality; R3-03 and R3-05 are wording residues. #898's
snapshot and strict-binding hardening is confirmed (86/86 tests, probe rows 16).

New and actionable: **R3-01 (low)**. An unbounded `issuedAt` lets a viewing-key holder lock the seller out of the
web ledger for one chain through backup import, with no in-app recovery. Neither #898 nor #873 fixes it, so it should
be bounded in `validateReceiptPayload` (on #898 or a follow-up) before backup import of receipts is relied on.
R3-02 narrows what #873 resolves for P12F-001. R3-03 to R3-05 are info.

## Refute pass

Refute-first skeptic, 2026-12-09. Read-only on source; only this section was appended. Refs: main `be9367ba`, #873
`080d22b3` (built `.p12f-wt/873`), #831 `ee6db9dd`, #898 `1c2d56f4`. Every cited line was checked with
`git show <ref>:<path>` and matches. #831 changes none of `receipts.ts`, `reconciliation-portable.ts` or
`ReconciliationLedger.tsx`. #898 changes only `receipts.ts` and keeps the same check (`:114`). #873 changes only
`reconciliation-portable.ts` and leaves `ReconciliationLedger.tsx:853` as it is. Independent probe written for this pass:
`/tmp/claude-0/s/751228320348/scratchpad/r3refute/probe.mjs`, run against the main `ux-vault` dist and the #873 dist
(`invoice-schema` is the same on both). The reviewer's component probe was also re-run on web sources identical to main
(2/2 pass).

| ID | Verdict | Severity | Reason |
|---|---|---|---|
| R3-01 | CONFIRMED | low (unchanged) | **Refutation attempts failed.** (1) Validator: `validateReceiptPayload` checks only `isSafeInteger && > 0` (main `:90`, #831 `:90`, #898 `:114`). Probe: a receipt with `issuedAt = 9e12`, signed by an unrelated key, passes `verifyReceipt` and `parseVerifiedReceipt`. (2) Vault: an attacker vault unlocked with the seller's viewing key archives it (`archiveReceipt` runs `verifyReceipt` and then `validateArchivedReceipt`, which reuses the same validator). `exportEncrypted`, then `previewImport` and `activateImport` in the seller's vault, gives **"backup import: ACCEPTED" on main and #873**. #873's `assertImportedReceipts` (`:441-443`) checks only the self-certifying signature. The stored entry keeps `issuedAt` 9e12 and the attacker signer. (3) Render: `new Date(9e12 * 1000).toISOString()` throws `RangeError: Invalid time value`. `ReceiptArchive` renders it without a guard whenever the ledger is unlocked and has receipts (main and #873 `:853`). The import preview shows only counts (`:637-638`), so nothing fails before activation. The only error boundary is `AppShell.tsx:478`, which wraps the whole view. (4) Recovery: the boundary resets when the view changes, so Scan works again until the ledger is unlocked. Every ledger action is inside the unlocked branch: lock, encrypted export, clear, invoice registry, receipt delete, clear and export, and backup import. `mergeImport` only adds, so a second backup cannot remove the entry. No other web code deletes from the `ghostpay-reconciliation-encrypted` store: `TagArchive` reads keys only, and the CLI cannot reach browser IndexedDB. The vault API's `removeReceipt` works (probe), but the UI cannot reach it. Recovery means deleting that IndexedDB store or record, or clearing site data, and losing that scope's ledger unless an earlier backup exists. (5) No honest path produces such a value: web `ReceiptPanel.tsx:200` and CLI `receipt.ts:102` use the clock, and even a milliseconds-for-seconds mistake (about 1.8e15 ms) stays inside the Date range. Pay never renders `issuedAt`. **Severity:** the precondition matches P12F-001 (holder of the seller's viewing private key plus a seller who imports the file). The impact is availability only, for one seller and chain ledger scope, with no effect on funds, keys or scanning. That is worse than P12F-001 only because the app offers no recovery, so low holds. **Fix note:** bounding `validateReceiptPayload` alone turns the crash into a `validateDocument` failure on every later decrypt, because `validateArchivedReceipt` reuses it. A vault that already holds such an entry then fails to unlock and still has no in-app recovery. Pair the bound with the defensive render, or drop or flag the entry on load. The regression test should also cover an already-stored out-of-range entry. |
