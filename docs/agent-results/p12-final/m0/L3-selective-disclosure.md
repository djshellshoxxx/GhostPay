# L3: selective disclosure (mission M3, plus the selective-disclosure parts of M2 and M4)

Static source reconciliation only. Nothing was installed, built, run, checked out, fetched or committed. Every cited test result is recorded evidence and was not re-run here.
Refs: `M` = `origin/main` ed1f19d1. `P831` = `origin/future/p12-selective-disclosure-isolated` 737bdbc5 (local snapshot of PR #831). `SD` = `packages/selective-disclosure`.
**Head drift.** The GitHub REST API (read only) reports that the remote PR #831 head is now `6065978a`, a draft, "Merge main into future/p12-selective-disclosure-isolated". A compare of 737bdbc5 against 6065978a lists **no** `packages/selective-disclosure/**` file. The source analysis below therefore also holds for 6065978a. CI on 6065978a was still running (5 in progress, 7 queued, 3 succeeded).

## 1. Scope read

- **`M` package files:**
  - `SD/src/{index,registry,envelope,verify,replay,dleq,encoding,types}.ts`
  - `SD/src/statements/{stealthReceipt,invoiceFields}.ts`
  - `SD/docs/DESIGN.md` (sections 2 and 3, the S1 export rule)
  - `SD/docs/REVIEW_LOG.md`, `SD/README.md`, `SD/package.json`
- **`M` app and CLI files:**
  - `apps/web/src/{AppLean,AppShell}.tsx`
  - `apps/web/src/views/Scan.tsx`, `apps/web/src/views/SellerKeys.tsx`
  - `apps/web/src/lib/{paymentKeyExport,stealthExport,receipts,reconciliationVault}.ts`
  - `apps/web/src/i18n/stealthExportPayerWarning.test.ts`
  - `packages/ux-vault/src/stealth-export-portable.ts:41-55`
  - `packages/invoice-schema/src/{sign.ts:44-46,schema.ts:56-80,receipts.ts:19-34}`
  - `packages/cli/src/commands/{receipt,export}.ts`
- **`M` scripts:** `scripts/privacy-completion/check.mjs`, `scripts/privacy-test-lanes.{json,mjs}`, `scripts/pages/verify-pages-site.mjs:51`.
- **`P831`:** `git diff origin/main...P831` for the whole package, plus a full read of:
  - `SD/src/{durableRegistry,exportGuard,secrets,index}.ts`
  - `SD/src/statements/{stealthReceipt,invoiceFields}.ts`
  - `SD/src/testutil/faultStore.testutil.ts`
  - `SD/docs/DESIGN.md` (whole file, especially sections 4-7), `SD/docs/REVIEW_LOG.md`
  - `docs/handoffs/P12_DURABLE_REGISTRY_20261208.md`, `docs/handoffs/P12_SELECTIVE_DISCLOSURE_20261203.md`
  - the test-name inventory of every SD test file
- **Other PRs:**
  - **PR #894:** `apps/web/src/lib/walletDisclosure.ts` handles external-wallet request review. It is not selective-disclosure evidence and is out of this lane.
  - **PRs #898 and #900:** diff stats and P12 mentions only.
  - **PR #873:** not selective disclosure. It is the L2 lane.

**Dormancy, confirmed on both `M` and `P831`.** `git grep "selective-disclosure"` over `apps/**` and `packages/cli/**` finds no hit. Outside the package, the only reference is the string `@ghostpay/selective-disclosure` in the production-consumer check (`M:scripts/privacy-completion/check.mjs:127`), which reports *blocked* when no consumer exists. No CLI command imports the package. Note that `scripts/pages/verify-pages-site.mjs:51` (`EXCLUDED_MODULE`) does **not** list `selective-disclosure`, so the Pages artifact check would not flag an accidental mount (see U1).

### What ships on `M` today as selective-disclosure evidence

All of this is reachable in the lean app. `AppLean.tsx:6` renders `AppShell` with `CORE_ORDER` (`AppShell.tsx:70`), which includes `scan` and `seller`.

- **Spec 18 per-payment key export**
  - `Scan.tsx:672-674` mounts `StealthExportPayment` for scheme-1 matches; `Scan.tsx:610` mounts `StealthExportArchive`.
  - `paymentKeyExport.ts:187` exports the public record (no secret).
  - `paymentKeyExport.ts:215` exports the encrypted keypair; `:224` exports the raw key; `:235` exports the encrypted archive.
  - `SellerKeys.tsx:665` mounts `StealthExportMaster`; `:708` mounts `StealthExportRecovery`.
  - `RecoveredPaymentKeys` (`paymentKeyExport.ts:289-321`) can re-reveal raw keys from an opened file.
  - This path discloses the one-time key `q`, which is **spend authority** for that address. The payer already knows `h`, so the payer can also derive `p_spend = q - h`. The UI warning is pinned by `stealthExportPayerWarning.test.ts:7-18`.
- **Seller-signed ordinary receipts**
  - `Scan.tsx:675-677` mounts `ReceiptPanel`; the CLI exposes `ghostpay receipt create|verify|export` (`receipt.ts:199-209`).
  - These disclose **all** payload fields: `txHash`, `stealthAddress`, `asset`, `amountMinorUnits`, `invoiceDigest`, `signerPublicKey`, `issuedAt` (`invoice-schema/src/receipts.ts:19-34`). They are not selective.
  - C10 hardening of this path: PR #898 changes `receipts.ts`; PR #900 changes docs only.
- **Nothing from `SD` ships.** No S1 shared secret `S` is disclosed anywhere on `M`. The S1-receipt plus exported-`q` hazard is therefore latent on `M`, not live.

## 2. Requirement matrix

Status is given as `M` / `P831`. Owner "main" means merged dormant code; "PR #831" means the live owner of `SD/**`.

| ID | Requirement | Status | Evidence | Tests (recorded, not re-run) | Owner | Notes |
|---|---|---|---|---|---|---|
| L3-R1 | Package dormant: no import from apps/** or CLI | IMPLEMENTED_VERIFIED / IMPLEMENTED_VERIFIED | Grep in section 1; `M:SD/package.json` description; `M:scripts/privacy-completion/check.mjs:127` | Consumer check reports blocked (`P831:docs/handoffs/P12_SELECTIVE_DISCLOSURE_20261203.md`: "Dormancy grep: no file outside the package imports") | main | No Pages-bundle exclusion guard (U1) |
| L3-R2 | Selective-disclosure evidence shipped on `M` is reachable | IMPLEMENTED_VERIFIED / same | Section 1 list | `StealthExportPayment.test.tsx`, `paymentKeyExport{,.recovery,.interop,.expiry}.test.ts`, `stealthExportPayerWarning.test.ts:7-18`, `ReceiptPanel*.test.tsx` | main | Not minimal disclosure: a key export hands over spend authority; seller receipts are full disclosure |
| L3-R3 | Minimal-disclosure payment evidence (S1/S2/S3) offered to users | AWAITING_OWNER_APPROVAL / same | Completion gates `M:scripts/privacy-completion/check.mjs:28-30`; handoff next action 1 ("Owner decision: whether F05 should consume this provider") | none | UNOWNED (owner decision) | AGENTS.md forbids activating experimental capabilities without approval |
| L3-R4 | Recipient sees only the fields the holder authorized (S2) | IMPLEMENTED_VERIFIED / same | `P831:SD/src/statements/invoiceFields.ts:320-373` (only `select` paths; each opening re-checked against `fieldDigests`); verifier `:400-490`; disclosed set `:482-488` | `invoiceFields.test.ts:100-110`; `adversarial.fuzz.test.ts:486-560` (P8, no undisclosed S2 values in outputs); `publicApi.security-acceptance.test.ts:185-203` (openings not transplantable) | main + PR #831 | Also disclosed: `invoiceDigest`, issuer and holder keys, digest count rounded up to 8. See R6 and R9 |
| L3-R5 | Commitment salts: entropy and length; no caller-injected randomness | PARTIAL / IMPLEMENTED_VERIFIED | `P831:invoiceFields.ts:258-283` (32-byte CSPRNG salt per leaf; a repeated salt, digest or decoy is `RNG_FAILURE`; random decoys pad to a multiple of 8); verify requires a 32-byte salt `:440`; public API rejects `rng`/`aux` `:215-220`. `M:invoiceFields.ts:187,202-203` still accepts a caller `rng` | `hardening.test.ts:238-266` (I4, issuance non-deterministic) | PR #831 | On `M`, a deterministic `rng` from a future consumer makes undisclosed-field digests guessable |
| L3-R6 | No public hash of low-entropy values | DEFECTIVE / DEFECTIVE | `invoiceDigest` = `keccak256("GhostPay.Invoice.v1\0" ‖ canonical(invoice))`, unsalted, covers every field (`M:packages/invoice-schema/src/sign.ts:44-46`). Signed into the S2 payload and disclosed (`P831:invoiceFields.ts:225-229,290,486`; `M:invoiceFields.ts:209,267,457`). The 16-byte `nonce` is an ordinary disclosable leaf (`invoiceFields.ts:121-148`; `M:invoice-schema/src/schema.ts:62-63`) | `invoiceFields.test.ts:104` asserts the digest equals the plain invoice digest, so it encodes the behaviour. No dictionary test | main + PR #831 | L3-F1 |
| L3-R7 | No secret in serialized proofs or outputs; witness hygiene | PARTIAL / IMPLEMENTED_VERIFIED | `P831:SD/src/secrets.ts:16-33` (`SecretBox` only, `assertNoSecrets`); `stealthReceipt.ts:395-443` (scope-tracked wipes). `M:stealthReceipt.ts:345-416` takes raw `Uint8Array` secrets and does not wipe `S` bytes | P8 `adversarial.fuzz.test.ts:486-560` (both refs); `hardening.test.ts:71-202` (`P831` only) | PR #831 | Documented residual: bigint scalars cannot be wiped (`DESIGN.md:271`) |
| L3-R8 | No leakage through error messages | IMPLEMENTED_VERIFIED / same | `SelectiveDisclosureError` message is the code only (`P831:SD/src/types.ts:271-276`); the verifier never throws and returns fixed reasons (`M:SD/src/verify.ts:28-41,217-303`); no `console`, storage or fetch in SD source (grep) | `hardening.test.ts:204-236`; `verify.test.ts:29`; `exportGuard.test.ts:141-154` (throwing accessor, 737bdbc5) | main + PR #831 | Verify is variable-time over public data (documented, `DESIGN.md:237`) |
| L3-R9 | Deterministic identifiers and residual correlation documented | PARTIAL / PARTIAL | `P831:DESIGN.md:165` (S1: M links receipts), `:204-205` (S2: presentations linkable), `:239` (Linkability row), `:314-324` (registry keys guessable); replay key `M:SD/src/replay.ts:12-22` | n/a | PR #831 | Undocumented: R6's dictionary oracle and the link to shipped C10 receipts (L3-F2) |
| L3-R10 | S1 receipt (discloses `S`) and per-payment key export are exclusive | MISSING / IMPLEMENTED_VERIFIED | `M:SD/src/index.ts:9-10` exports a synchronous `createStealthReceipt` with no registry, a public `aux`, and `proveDleq` (`M:stealthReceipt.ts:345-416`). `P831:exportGuard.ts:83-109` (`reserveStealthKeyExport`); `stealthReceipt.ts:445-479` (requires acknowledgement, marks before return, address-keyed on every chain) | `exportGuard.test.ts:82-230` (both orders, race `:103-117`, cross-chain, fail closed); `publicApi…test.ts:289-360` (lost acknowledgements; demonstrates `p_spend = q - H(S)`) | PR #831 | On `M` this is latent only (L3-F4) |
| L3-R11 | DLEQ nonce safety and transcript binding | IMPLEMENTED_VERIFIED / same | Hedged nonce `M:SD/src/dleq.ts:52-60` (tag ‖ p_view ‖ CSPRNG aux ‖ P_view ‖ R ‖ S ‖ factsDigest; retries; `aux`/hash input wiped). Challenge `:26-31` binds G, P_view, R, S, A1, A2, factsDigest. factsDigest binds every fact (`stealthReceipt.ts:61-63`). The control signature binds factsDigest, c, s and context (`:65-83`) | `dleq.test.ts:29,146,151` (transplant to other facts/R rejected); `stealthReceipt.test.ts:323-398`; `hardening.test.ts:190,260` | main | On `M`, caller `aux` only makes issuance deterministic: k still depends on the secret and factsDigest, so no cross-statement nonce reuse |
| L3-R12 | Verification needs no undisclosed plaintext | IMPLEMENTED_VERIFIED / same | S1 check uses only body facts, including the disclosed `S` (`P831:stealthReceipt.ts:278-344`); S2 uses disclosed openings plus public digests (`invoiceFields.ts:400-490`); S3 uses address plus signature | `verify.test.ts:19`; `stealthReceipt.test.ts:76-155` | main | |
| L3-R13 | Canonical envelope | IMPLEMENTED_VERIFIED / same | `M:SD/src/envelope.ts:22-43`: size cap before parsing; strict JSON; `canonicalize(parse(t)) === t`; exact keys; per-statement cap | `envelope.test.ts:12-60` (R7); `adversarial.fuzz.test.ts:471-485` (P2b whitespace) | main | |
| L3-R14 | Version and method downgrade rejection | IMPLEMENTED_VERIFIED / same | `M:envelope.ts:39-42` (`UNSUPPORTED_VERSION`/`METHOD_MISMATCH`, `unsupported`); version sits inside every signed payload (`stealthReceipt.ts:71-73`, `invoiceFields.ts:286-287,419`, EIP-191 header `encoding.ts:105`) | `envelope.test.ts:40-46`; `adversarial.fuzz.test.ts:221` (cross-statement) | main | Only v1 exists, so there is nothing to downgrade to |
| L3-R15 | Replay store fails closed | IMPLEMENTED_VERIFIED / same | `M:SD/src/verify.ts:271-293`: consumed last; retention from verifier-owned values only; timeout, throw or garbage gives `indeterminate`. `M:SD/src/replay.ts:46-66`: never evicts unexpired keys; bad clock gives `unavailable` | `replay.test.ts:27-90`; `verify.test.ts:186-276`; `adversarial.fuzz.test.ts:339` (P5 concurrency) | main | Front-running documented (`DESIGN.md:97-99`) |
| L3-R16 | Durable replay store for a production verifier | MISSING / MISSING | Only `MemoryReplayStore` exists (process-local) | n/a | UNOWNED (owner-gated with R3) | Needed only once a verify UI exists |
| L3-R17 | Reservations survive reload (named issue 1) | MISSING / IMPLEMENTED_VERIFIED | `P831:SD/src/durableRegistry.ts:57-117` over an injected `AtomicRecordStore` (`:36-40`) | `durableRegistry.test.ts:23-58`; fuzz I1-I6 (`durableRegistry.fuzz.test.ts:1-15,168-193`; 100,000 cases, 0 failures at fa18c2a3 per `P12_DURABLE_REGISTRY_20261208.md`) | PR #831 | Contract level only: `FaultStore` is an in-memory model (`faultStore.testutil.ts:36-47`); real IndexedDB is never exercised. The non-durable `EphemeralTestReceiptIssuanceRegistry` is still a public export (`P831:SD/src/index.ts:11-18`; L3-F7) |
| L3-R18 | Atomic issuance, no issue-then-mark TOCTOU (named issue 2) | MISSING / IMPLEMENTED_VERIFIED | `P831:stealthReceipt.ts:453-479`: build, then atomic `markIssued`, then return only on `'recorded'`. CAS loop with read-back `durableRegistry.ts:96-117` | `exportGuard.test.ts:103-117,192-230`; `durableRegistry.test.ts:87-185` (two instances with yields, lost ack, dropped write, bounded retries) | PR #831 | Re-issuing for the same address is idempotent by design: every receipt discloses the same `S` |
| L3-R19 | Export reservation is atomic and persistent (named issue 3) | MISSING / IMPLEMENTED_VERIFIED | `P831:exportGuard.ts:83-109`; permanent reservation by design (`DESIGN.md:342-344`) | `exportGuard.test.ts:82-154`; `durableRegistry.test.ts:34-51`; `publicApi…test.ts:311-330` | PR #831 | No caller on `M` (R22) |
| L3-R20 | Reservations bound to account/session/namespace | MISSING / PARTIAL | `P831:durableRegistry.ts:61-76`: namespace is any 1..256-char caller string; `DESIGN.md:314-324` says it MUST be stable and derived from the seed, but nothing checks it against the keys used in `createStealthReceipt` | `durableRegistry.test.ts:61-73` (isolation by namespace only) | PR #831 | L3-F3 |
| L3-R21 | Production `AtomicRecordStore` adapter, e.g. IndexedDB (named issue 4) | MISSING / MISSING | Grep for `AtomicRecordStore\|DurableReceiptIssuanceRegistry\|reserveStealthKeyExport\|markExported` hits only `P831:SD/**` and docs; nothing on `M`, #873, #898, #900 or #894. Closest primitive: `M:apps/web/src/lib/reconciliationVault.ts:68,128,144` (`read`/`compareAndSwap(key,expected,next,guard)`, `ux-vault/src/reconciliation-portable.ts:112-116`) | none | UNOWNED (owner-gated) | That store is scoped per seller and **chain**, and is owned by #818/#821. Reusing it per chain would re-open the R-D2 #1 cross-chain bypass |
| L3-R22 | App obligations before mount: guard in every key-export path, backfill past exports, "unknown" state on restore, persistent storage, marks in encrypted backup | AWAITING_OWNER_APPROVAL / same | `P831:DESIGN.md:304-344`. `M` export paths call no guard: `paymentKeyExport.ts:215,224,235`, `RecoveredPaymentKeys :289-321` | n/a | UNOWNED (owner decision) | Completion gate `check.mjs:29-30` is blocked |
| L3-R23 | Real read-only `AnnouncementEvidencePort` | MISSING / MISSING | Handoff next action 3; gate `check.mjs:28` | n/a | UNOWNED (owner-gated) | |
| L3-R24 | DESIGN claims match code | IMPLEMENTED_VERIFIED / same | Checked against code: context validation and snapshot before parsing (`verify.ts:105-175`); order of checks (`:222-293`); S2 issuer signature checked before the pin (`invoiceFields.ts:457-459`); fabrication boundary (`stealthReceipt.ts:314-317`); L1, L2, I4 and the durable-registry text (`DESIGN.md:257-352`); app paths named at `:304-312` exist on `M` | as cited above | PR #831 | Nit: `DESIGN.md:235` says "≤ 3 scalar mults per S1", `:244` says "2 double-scalar + 1 single, 3 hashes"; the code does 5 multiplications plus a recovery and about 6 hashes. In leaves mode the issuer signs a caller-supplied `invoiceDigest` (`invoiceFields.ts:233-244`), consistent with the S2 statement wording |

Count per ref (24 rows):
- **`M`:** 10 IMPLEMENTED_VERIFIED, 3 PARTIAL, 1 DEFECTIVE, 8 MISSING, 2 AWAITING_OWNER_APPROVAL.
- **`P831`:** 16 IMPLEMENTED_VERIFIED, 2 PARTIAL, 1 DEFECTIVE, 3 MISSING, 2 AWAITING_OWNER_APPROVAL.

## 3. Named prior issues

| Issue | On `M` | On PR #831 (737bdbc5; `SD` identical at 6065978a) | Evidence |
|---|---|---|---|
| (1) Registry reload loses issuance and export reservations | STILL-PRESENT, in a stronger form: there is no registry at all and the S1 issuer is unguarded | RESOLVED-IN-PR #831, package level. `DurableReceiptIssuanceRegistry` persists through the injected store; the ephemeral registry is labelled test-only but still exported (L3-F7) | `M:SD/src/index.ts:9`; `P831:SD/src/durableRegistry.ts:57-117`; `durableRegistry.test.ts:23-58` |
| (2) Atomic issuance (issue-then-mark TOCTOU, double issuance) | STILL-PRESENT: synchronous issuer, no mark | RESOLVED-IN-PR #831 (R-D2 #2). An atomic two-way mark decides; the envelope is returned only after `'recorded'`. Repeat issuance for the same address is idempotent (same `S`) | `P831:stealthReceipt.ts:453-479`; `exportGuard.test.ts:103-117`; `REVIEW_LOG.md` R-D2 table |
| (3) Export reservation: exclusivity, persistence, atomicity, session/namespace binding | STILL-PRESENT: no reservation API; four `M` export paths unguarded | Exclusivity, atomicity and persistence: RESOLVED-IN-PR #831. Namespace and session binding: STILL-PRESENT (PARTIAL, L3-F3). App wiring: not done (owner-gated) | `P831:exportGuard.ts:83-109`; `durableRegistry.ts:61-76`; `DESIGN.md:304-344` |
| (4) Production atomic store adapter (IndexedDB) for `durableRegistry` | MISSING | MISSING. The handoff says so explicitly: "Back the store with encrypted vault storage … Real-browser reload behavior is not tested here" | Grep in R21; `P831:docs/handoffs/P12_DURABLE_REGISTRY_20261208.md` "Still open" |

Integration note. `git merge-tree origin/main P831` (737bdbc5) shows add/add conflicts in `docs/handoffs/PRIVACY_SECURITY_TESTS_20261205.md` and `docs/handoffs/privacy-security-20261205/verification.json`, plus `docs/ai/ACTIVE_WORK.md`. At remote 6065978a these are RESOLVED-IN-PR #831: `M`'s FHE handoff is kept, and the P12 copy moved to `docs/handoffs/P12_PRIVACY_ACCEPTANCE_20261205.md` and `docs/handoffs/privacy-security-20261205/p12-verification.json` (read through the REST contents API, not fetched).

## 4. Findings

| ID | Severity | Confidence | Location | Failure scenario | Suggested fix | Owner of the path |
|---|---|---|---|---|---|---|
| L3-F1 | medium | CONFIRMED (code path traced: issue, present, verify output) | `SD/src/statements/invoiceFields.ts`: `P831:225-229,290,486`; `M:209,267,457`. Digest source: `M:packages/invoice-schema/src/sign.ts:44-46` | A holder presents an S2 attestation and discloses `nonce` (a natural invoice identifier for an auditor), `metaAddress`, `signer`, `token`, `fiat.currency`, `chainId`, `expiresAt` and `feePolicy`. It withholds only `fiat.minorUnits`, `tax.minorUnits` and `tax.rateBps`. The verifier rebuilds the canonical invoice for each candidate amount, recomputes `keccak256("GhostPay.Invoice.v1\0" ‖ canonical)` and compares it with the disclosed `invoiceDigest`. A match reveals the withheld amount in at most about 10^k hashes. Separately, anyone who holds the invoice link (the payer, or a forwarded-link recipient) recognises every presentation of it | v2 statement, or before any mount: replace `invoiceDigest` in the attestation with a hiding commitment `taggedSha256(tag, salt32, invoiceDigest)` whose salt is a holder-only opening. At minimum, make `nonce` a non-disclosable leaf, document the oracle in DESIGN S2, and add a test asserting a withheld low-entropy field cannot be recovered from the envelope | PR #831 (live owner of `SD/**`); the merged dormant copy on main |
| L3-F2 | low | CONFIRMED | `P831:SD/docs/DESIGN.md:204-205,239`; `M:apps/web/src/lib/receipts.ts:108`; `M:packages/invoice-schema/src/receipts.ts:21` | A shipped C10 seller receipt carries the same unsalted `invoiceDigest` together with `txHash`, `stealthAddress` and `amountMinorUnits`. A verifier holding both artifacts joins the S2 presentation, which withheld the amount, to the receipt and learns the amount and the payment address. S1 then joins through `txHash`/`stealthAddress` and the payee meta-address. DESIGN mentions correlation only generically and never names C10 receipts | Document the cross-artifact chain S2 ↔ C10 receipt ↔ S1 in DESIGN sections 3 and 4. The L3-F1 fix removes the S2 side of the join | PR #831 |
| L3-F3 | low | SUSPECTED (integration hazard; design enforces nothing) | `P831:SD/src/durableRegistry.ts:61-76,86-94`; `DESIGN.md:314-324` | The app builds the registry with a per-device id, a per-session id, or the previous account after an in-tab key switch or restore. The receipt is marked under namespace X. A later `reserveStealthKeyExport` under namespace Y reads `null`, records `exported`, and `q` is exported. The receipt holder, who knows `S`, then computes `p_spend = q - keccak(S) mod n` | Derive the namespace inside the package from the payee spending public key, or key on address only (addresses are already unique per spend key) inside per-vault encrypted storage. Alternatively, have `createStealthReceipt` and `reserveStealthKeyExport` assert the registry namespace equals `H(spendingPublicKey)`. Add a test | PR #831 |
| L3-F4 | medium (latent) | CONFIRMED for the code; exploit needs a future consumer | `M:SD/src/index.ts:9-10`; `M:SD/src/statements/stealthReceipt.ts:345-416` (raw secrets, public `aux`, no registry or acknowledgement); `M:SD/src/statements/invoiceFields.ts:187,202-203` (public `rng`); `M:SD/docs/DESIGN.md:167-169` ("any future export UX must block or warn") | Any feature that imports `@ghostpay/selective-disclosure` from main, for example a receipt UI, can issue an S1 receipt for a payment whose `q` was already exported through `StealthExportPayment` (`Scan.tsx:672-674`). It can also issue one and export afterwards with no refusal. The receipt holder then recovers `p_spend` and can sweep every payment to the meta-address | Land the PR #831 L1, L2 and I4 hardening before any consumer exists. Until then keep the package unmountable (U1). No change to `M` export paths is needed while `SD` is dormant | PR #831 |
| L3-F5 | low | CONFIRMED | `M:scripts/privacy-test-lanes.json:121-140` (filter `publicApi.security-acceptance.test.ts`); `M:scripts/privacy-test-lanes.mjs:42-46` | On `M` the file exists only on PR #831. Running lane `p12-disclosure` stress on main always fails with "Required test filter did not execute". This fails closed, but a qualification run reports P12 red for a tooling reason, and that stays true indefinitely if #831 is never merged | None needed if #831 merges. If #831 is abandoned, drop the filter from the `M` lane | main lane registry (98e8a398); resolves with PR #831 |
| L3-F6 | low (wording) | CONFIRMED | PR #900 `docs/handoffs/C10_ORDINARY_SIGNED_RECEIPTS_20261208.md:16` | It calls P12 "ZK/circuit selective disclosure (frozen/dormant)". P12 has no circuit, only S1's DLEQ is zero knowledge, and P12 is dormant, not frozen: STOP_WORK protects selective-disclosure evidence as shared core. A reader could treat P12 as stopped scope | Reword to "dormant, unmounted P12 statements (DLEQ + signatures + salted commitments)" | PR #900 |
| L3-F7 | low | SUSPECTED (misuse) | `P831:SD/src/index.ts:11-18`; `exportGuard.ts:44-81` | A future consumer picks the exported `EphemeralTestReceiptIssuanceRegistry`, perhaps because the bench uses it (`bench/suite.mjs:8,150`). A reload forgets an `exported` mark, a receipt is then issued for that address, and named issue (1) returns | Move it to a `./testing` subpath export or have the bench import it from `dist/exportGuard.js`. Keep it out of the main entry point | PR #831 |

## 5. Remaining tasks

### Unowned and executable now (no activation)

**U1: dormancy containment guard.**
- Add `selective-disclosure` to `EXCLUDED_MODULE` in `scripts/pages/verify-pages-site.mjs:51`, with a case in `scripts/pages/verify-pages-site.test.mjs`.
- Add `scripts/tests/p12-dormancy.test.mjs`. It should assert that no file under `apps/**` or `packages/cli/**` imports `@ghostpay/selective-disclosure`, and that the lean Pages build contains no `ghostpay.sd.` statement id.
- This is a bounded containment change in the spirit of STOP_WORK. No ACTIVE_WORK claim covers these paths. When the owner approves mounting, the guard is removed deliberately.

**U2: owner-decision brief.**
- Record in `docs/agent-results/p12-final/` that `M`'s only selective-disclosure evidence is Spec 18 key export (spend authority for that address, plus `p_spend` toward the payer) and full-disclosure seller receipts.
- Record that minimal-disclosure P12 evidence needs an explicit owner decision (L3-R3). This is documentation only.

### Owner-gated (AWAITING_OWNER_APPROVAL; unowned once approved)

**U3: encrypted `AtomicRecordStore` adapter.**
- New `apps/web/src/lib/sdIssuanceRegistryStore.ts`: one IDB readwrite transaction per CAS, resolving on `tx.oncomplete`, values encrypted under the account vault key.
- Scope it per account and keep it chain-independent. Do not reuse the per-chain `reconciliationVault` scope.
- Test it in real Chromium, Firefox and WebKit across reload and browser restart.

**U4: wire `reserveStealthKeyExport` into the export paths.**
- Wire it into `apps/web/src/lib/paymentKeyExport.ts` `exportEncryptedPayment`, `exportRawPrivateKey`, `exportPaymentArchive` (reserve every address before any key, refuse the whole archive on any refusal) and `RecoveredPaymentKeys` raw reveal.
- Run it inside the existing session guard.
- Handle the backfill and restore states, per `DESIGN.md:325-344`:
  - Backfill: past exports are unknown, so either backfill them or keep receipt issuance disabled.
  - Restore: treat a restored wallet with an empty registry as "unknown".
  - Request `navigator.storage.persist`.
  - Carry the marks in the encrypted backup.

**U5: verifier infrastructure.**
- A durable verifier `ReplayStore`.
- A read-only `AnnouncementEvidencePort` over chain-adapters with two-RPC cross-checking (`check.mjs:28`).

### Belonging to existing owners

- **PR #831 (live session `01KtKj8m4YDLpeRfSeajCVGV`):**
  - L3-F1 (salted invoice commitment or non-disclosable `nonce`, plus a test).
  - L3-F2 (DESIGN cross-artifact text).
  - L3-F3 (namespace binding).
  - L3-F7 (entry-point hygiene).
  - DESIGN nits in R24.
  - Merging #831, which resolves L3-F4 and L3-F5. No full-suite result is recorded at 737bdbc5 or 6065978a; the last recorded full SD runs are 331/331 at 787fab7b and 342/342 on the 9cf9b3d2 base.
- **PR #900:** L3-F6 wording.
- **PR #898:** C10 receipt verification strictness, on the evidence path but outside this lane.
- **PR #873 / L2:** the receipt archive.
- **PR #894:** wallet-request disclosure, unrelated to selective disclosure.
