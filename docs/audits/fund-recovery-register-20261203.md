# Fund recovery, expiry and refund: gap register status (2026-12-03)

Salvaged from stale audit PRs #455 (`REC-P0-01`..`REC-P1-07`) and #459 (Scheme-2 policy accounts, written against main `eb59d93c`). Every row below was **re-read against main `09af80e3`** on 2026-12-03 by source inspection only. No test, browser, local-chain or fund-moving run was performed for this register, so it is **not** a qualification, not an audit, and not a claim that funds are safe. GhostPay is experimental, testnet-only and not audited. Policy accounts (Scheme 2) are an experimental, default-off feature outside the beta scope; this record does not activate or advertise them ([stop-work record](../ai/STOP_WORK_20261125.md)).

## Recovery, expiry and refund register (#455)

| ID | Original finding | Status on main `09af80e3` | Evidence (source read) |
|---|---|---|---|
| REC-P0-01 | Independent EVM payment-key export/recovery missing from main | **Resolved in source; end-to-end qualification not re-run** | `apps/web/src/lib/paymentKeyExport.ts` now exists on main (it did not at `eb59d93c`). |
| REC-P0-02 | `finishAttempt` could overwrite a recorded wallet hash | **Resolved in source** | `duplicateAttemptJournal.ts` `finishAttempt` refuses an id collision with another action and refuses a different hash for an already `submitted` record ("A returned wallet hash must never overwrite the hash of a recorded submission"). |
| REC-P1-03 | Attempt journals tab-scoped (`sessionStorage`); no cross-tab guard | **Resolved for the sweep journal, 2026-12-09 (limit recorded)** | Wallet journal: durable `localStorage` plus `navigator.locks`, legacy `sessionStorage` migrated once, missing Web Locks refuses. Sweep journal (`sweepAttemptJournal.ts`, `state.tsx`): durable `localStorage`; legacy tab journal merged once (conflicting unresolved locks refuse); re-read before every begin/resolve and on `storage` events (cross-tab compare-and-swap, an unresolved lock vanishing from storage disarms signing); no durable tombstone; an unreadable record is cleared only by an explicit two-step discard in the Sweep view, which removes only the unreadable part (records that still decode keep guarding their own address; `sweepJournalSalvage.ts`), and a failed write offers a re-read of the unchanged saved journal instead of a discard (follow-up 2026-12-10 for the #928 section D observation; no real browser run). **Recorded limit:** the sweep path is synchronous, so it has no `navigator.locks` or IndexedDB snapshot; a browser that caches `localStorage` per process can show a second tab a stale value briefly. Covered by `state.sweep.test.ts`, `sweepAttemptJournal.test.ts`, `Sweep.test.tsx` (jsdom); no real two-tab browser test was run. |
| REC-P1-04 | No proven invoice-expired ledger state / late-payment-to-invoice join | **Partly resolved in source for observed on-chain payments (2026-12-12, limits remain)** | Browser seller ledger shows a linked observation at or after expiry as late, not on time (`ReconciliationLedger.tsx`); late acceptance needs current complete scan evidence (`ReconciliationLedger.invoices.test.tsx`); CLI/merchant-ledger counts only payments before expiry (`merchant-ledger/src/reconcile.ts`). Expiry stays a client-clock, advisory check (ADR-0003). Router-level join not re-verified. Source pin `803cdde`; 62 + 36 existing tests passed. See [rec-p1-04-expiry-verification-20261212.md](rec-p1-04-expiry-verification-20261212.md). Not an audit. |
| REC-P1-05 | No real refund authority or execution | **Open, unchanged** | `packages/cli/src/commands/merchant-refund.ts` still reports `authorityVerified:false`, `paymentVerified:false`, `executed:false`, and `merchant refunds execute` always exits 5. The router has no refund method; automatic refund of a completed direct transfer is not applicable. |
| REC-P1-06 | Policy-account owner-key-loss recovery is an unaccepted model | **Open, unchanged** | `ADR-0028` status is "Unaccepted candidate; executable design model only"; `PolicyAccount.initialize` fixes the owner and no rotation method exists. |
| REC-P1-07 | Interrupted-sweep, backup round-trip, reorg, wrong-chain recovery not demonstrated | **Open** | Needs an exact-head local-chain plus browser matrix; not run here. |

Reference expiry behaviour that still holds: invoice expiry is a client-side pre-payment check, not chain-enforced cancellation; a changed clock after a wallet request may have been submitted does not show the payment was cancelled.

## Scheme-2 policy accounts (#459), rows re-checked

| Original finding | Status on main `09af80e3` |
|---|---|
| Feature flag defaults off (`VITE_GHOSTPAY_EXPERIMENTAL_POLICY=1` opt-in) | **Still true** (`features/policy/flag.ts`). |
| Seller record import deduplicated only by `policyHash` | **Resolved in source**: `features/policy/recordIdentity.ts` and `PolicyView.recordIdentity.test.tsx` now exist. Not re-run. |
| `PINNED_POLICY_DEPLOYMENTS` empty, no approved deployment profile | **Still true** (`chain.ts`: `Object.freeze({})`). |
| Router admits a payment to a predicted counterfactual account without proving it can be deployed (P0 structural risk) | **Still true in source**: `GhostPayPolicyRouter._checkPolicyAccount` only compares the recipient with `FACTORY.predictAddress(owner, policyHash)`. No local-chain reproduction was run. Do not enable real-value policy payments without a reviewed fail-closed or deployability design. |
| Owner-key recovery, immutable policy replacement | **Still missing** (see REC-P1-06). |
| Automatic refund of an expired completed payment | **Not applicable** to the direct-transfer router. |

Other #459 rows (asset coverage guards, withdrawal journal, deployment evidence) were **not** re-verified here and should be treated as unknown until re-read.
