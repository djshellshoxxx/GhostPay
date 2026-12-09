# GP-P12-FINAL: owner decisions needed

These items are classified AWAITING_OWNER_APPROVAL in the [completion matrix](M0_COMPLETION_MATRIX.md) and the
[findings ledger](FINDINGS_LEDGER.md). This mission does not implement them. Each one would change a privacy promise, a
persisted data format, a user flow, or the dormancy of P12.

The recommendations are engineering opinions and are labeled as such. Nothing here activates P12 or changes the
approved privacy promises. Source: main `ed1f19d1`, #831 `dff0ddc7`, #873 `080d22b3`.

## D1. Activating P12 selective disclosure

**State.** The `packages/selective-disclosure` package is dormant: no app or CLI imports it. A guard checks this on #903
(`scripts/tests/p12-dormancy.test.mjs`). The lead's batch 3 adds a second guard through `lean-exclusions.mjs`.

At package level, #831 resolves three issues:
- Registry reload, via `DurableReceiptIssuanceRegistry` over an injected atomic store.
- Atomic issuance: the envelope is returned only after the mark is recorded.
- Exclusive export reservation.

**Activation still requires:**
1. An encrypted, chain-independent `AtomicRecordStore`. None exists on any ref. It must live in encrypted vault
   storage, not in plaintext IndexedDB keys (DESIGN §7).
2. `reserveStealthKeyExport` wired into every per-payment key export path. Today those paths are
   `apps/web/src/lib/paymentKeyExport.ts:215,224,235,289-321`. The wiring also needs:
   - a backfill for exports made before activation;
   - restored profiles treated as "unknown";
   - the marks carried in backups.
3. A durable `ReplayStore` and a read-only `AnnouncementEvidencePort`. The `ReplayStore` contract must require (M5 R1-07, P12F-020): atomic
   consume; durability for the whole retention window across restarts; refusal when `retainUntilSec` is not after the store's clock; and a
   documented rule that an `indeterminate` verify result (store timeout) needs a fresh challenge, because the late store write still consumes it.
   An app mounting S1 should also warn or refuse when a stealth address has more than one announcement (R1-09, suspected).
4. A namespace derived from the seed identity, as DESIGN requires. The namespace is currently an unchecked caller
   string (refuted nit L3-F3).
5. A rule never to give the same verifier an S2 (`invoice-fields`) presentation together with a signed receipt or a ledger export
   for the same invoice (P12F-030). Signed receipts (`packages/invoice-schema/src/receipts.ts`, `invoiceDigest`) and the
   ADR-0026 ledger annotation carry the raw, unsalted invoice digest. With it, a verifier can enumerate hidden low-entropy S2
   fields offline and link presentations, which undoes the P12F-004 salting. Keep the one shared digest
   (`invoiceOpening.invoiceDigest` already matches ledger and receipt matching; do not add a second one).

**Today's disclosure evidence on main** is the Spec 18 per-payment key export, which hands over spend authority, plus
full-disclosure signed receipts. Neither one is minimal disclosure.

**Recommendation.**
- Merge #831 as dormant hardening only, once CI passes and review is done.
- Treat activation as its own milestone, with items 1–5 as its acceptance criteria and with browser qualification on
  Firefox and WebKit, which this mission could not run (see M8).

## D2. Receipt issuance: opt-in archive or sign-and-commit (P12F-007)

**State.** ADR-0026 Decision 7 makes archiving opt-in. A seller can sign a receipt, share it, and close the tab without
archiving it, which leaves no local record.

**Options.**
- (a) Keep opt-in and show a warning when a signed receipt is not archived.
- (b) Commit to the archive automatically on signing. Signing would then succeed only after the commit.

**Recommendation.** Choose (a) for beta. Option (b) changes a documented decision.

## D3. Receipt deletion and backup resurrection (P12F-010)

**State.** When an older backup is imported, a deleted receipt comes back, because receipts have no tombstones. The
behavior is characterized in `packages/ux-vault/src/reconciliation-import.p12f.test.ts`.

**Options.**
- (a) Add a confirmation warning. The lead's batch 3, after #873.
- (b) Add receipt tombstones. This changes the persisted vault format and needs a migration.

**Recommendation.** Do (a) now and decide (b) separately, with a format-compatibility review.

## D4. Minimal-by-default receipts / receipt v2 (P12F-017)

**State.** A signed receipt carries `txHash`, `stealthAddress`, the exact `issuedAt` and `signerPublicKey`. These link
the receipt to the payment and correlate receipts from the same signer. The leak is already known and disclosed:
`PRIVACY_THREAT_MODEL.md` recommendation #9 and `privacy-limits.md`.

**Decision needed.** Should there be a minimal receipt mode or a v2? A v2 could bind a log index or block hash, link
to a P12 statement, and carry settlement status.

**Constraint.** A v2 is a new signed format. It needs a version negotiation path that does not downgrade, and v1 must
still be accepted for existing archives.

## D5. Issuing a receipt for an on-time payment to an expired invoice (P12F-002)

**State.** The web path (`apps/web/src/lib/receipts.ts:95`) and the CLI (`packages/cli/src/commands/receipt.ts:53-59`)
check expiry against the wall clock, not the payment time. This is accepted residual D-4.

**Recommendation.** Check expiry against the block time of the finalized payment. The #898/#900 handoffs say #886
claims this. The claim is not verified.

## D6. Corrupt vault scope (P12F-009)

**State.** If one scope fails to decrypt, every archive, remove, export and import in it is blocked. The only way out
is to clear site data, which destroys the sole copy. No reachable trigger is known today.

**Recommendation.** Quarantine the scope without deleting it: move it aside and keep it, then show a recovery path in
the UI. This touches vault internals (#818/#821), so the owner must authorize it.

## D7. TagArchive import atomicity (P12F-016, full profile only)

**State.** A partial import is deliberate, commented, tested and reported to the user.

**Recommendation.** No change unless the owner requires all-or-nothing imports.

## D8. Export authorization step-up and backup-export reservation (L4-R2/R3)

**State.** Plaintext receipt export asks for confirmation (`ReconciliationLedger.tsx:873`). No reservation or step-up
exists for backup export. The idle lock resets the ledger.

**Recommendation.** Leave this as is for beta. Revisit it together with D1 if P12 export reservations are activated.
