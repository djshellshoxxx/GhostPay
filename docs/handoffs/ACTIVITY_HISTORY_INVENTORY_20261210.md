# Activity history inventory (M1) — GP-ACTIVITY-HISTORY-FINAL, 2026-12-10

Source pin: `origin/main` `05a2925fa`; branch `claude/vibrant-bardeen-mn6l4l`. Method: read-only code reading by a Haiku
inventory worker, no tests run. **Reported, not verified**, except the two items marked *(lead-verified)*. Re-verify any
line reference before relying on it.

## Finding

No unified transaction history exists on main. There are two separate presentations and one unwired exporter:

- Incoming: `ReconciliationLedger` (inside `views/Scan.tsx`), rows from the encrypted vault `ReconciliationRecord`.
- Outgoing: `WalletAttempts` (Pay, Registry, PolicyPay), rows from the wallet attempt journal. Outgoing attempts store no
  amount, fee, recipient or block time: `AttemptInput` holds only key, chainId, account, kind and a call digest *(lead-verified,
  `apps/web/src/lib/duplicateAttemptJournal.ts` `AttemptInput`)*.
- `packages/ux-export` has a formula-safe CSV encoder and a `LedgerRow` shape, but `apps/web` does not depend on it
  *(lead-verified, `apps/web/package.json` and a grep of `apps/web/src`)*.

## Requirement classification

| # | Requirement | Class | Evidence (reported) |
| --- | --- | --- | --- |
| 1 | Incoming row | incomplete | `ReconciliationLedger.tsx:496-527`; `reconciliation-portable.ts:9-33` |
| 2 | Outgoing row | incomplete | `WalletAttempts.tsx:38,116`; no amount/time/recipient/fee by design |
| 3 | Status presentation | missing | five vocabularies: `TransactionPhase` (12), `AttemptResolution` (8 tags), `evidenceStatus` (4), ux-export `LedgerStatus` (3), `WalletAttempt.status` (2) |
| 4 | Filtering (direction, asset, network, date, status, privacy mode) | missing | text search only, `ReconciliationLedger.tsx:453-455` |
| 5 | Sorting and tie-break | missing | render order = stored order; no sort call |
| 6 | Timestamps | incomplete | `blockTimestamp` validated but not displayed; `recordedAt` is local save time |
| 7 | Amount formatting | implemented in ledger, leaks elsewhere | bigint end to end; raw minor units leak in `InvoicePaymentSummary.tsx`, `ReceiptPanel.tsx:280` |
| 8 | Fee display | missing | no source field in vault record or attempt journal |
| 9 | Transaction-reference search | implemented (basic) | substring over many raw fields, `reconciliation-portable.ts:261-268` |
| 10 | Details view | incomplete | inline cards only |
| 11 | Explorer links | missing | none in scope |
| 12 | Export | incomplete | vault backup and receipts JSON real; history CSV unwired |
| 13 | Privacy masking | incomplete | view-level `SensitiveContent` only; row-level, clipboard, title, aria unverified |
| 14 | Empty vs filtered-empty | incomplete | one `ledger.empty` string for both |
| 15 | Error and degraded states | implemented | storage unavailable, corrupt, oversize, unsupported version, duplicates |
| 16 | Account, network, session isolation | implemented | reset on lock/session/chain/seller change; stale-scan tests |
| 17 | Mobile, keyboard, aria | unverified | native elements; no device or keyboard test found |
| 18 | One component | duplicated | four amount-label copies, three unix-time paths, three status-text paths |

`packages/merchant-ledger` duplicates `ux-export` and belongs to stopped product F04: noted, not counted as core.

## Reusable helpers

`apps/web/src/lib/format.ts` (`formatUnits`, `parseUnits`, `formatUnix`, `shortHex`), `lib/displayText.ts` (`safeText`),
`lib/downloadNames.ts` (`neutralDownloadName`), `lib/transactionOutcome.ts` (`TRANSACTION_PHASE_KEYS`),
`components/SensitiveContent.tsx` (`PrivacyBoundary`), `ux-vault` `searchReconciliationRecords`; in packages:
`ux-export` `encoder.ts`, `text.ts` (`neutralizeFormula`), `time.ts`, `amount.ts`.

## Initial completion estimate (code-reading basis, low confidence)

About 30-35% of the full activity-history requirement set: rows 25%, status 30%, filter/sort 5%, timestamps 45%, amounts
60%, fee 5%, reference search 60%, details 30%, explorer 0%, export 35%, masking 40%, empty states 30%, errors 75%,
isolation 75%, a11y/mobile 35%.

## Boundary decision (ownership scan of 241 open PRs, 2026-12-10)

The presentation components are contested: #906 (batch 3, conflicting), #886, #852, #587/#609/#383 (stale timestamp
retention donors), #938 (reconciliation vault), #921 (ux-export), #898/#900 (receipts). Team A therefore owns only NEW files
under `apps/web/src/lib/activity/` (pure presentation model, formatting, filter/sort, scope guard, export), plus a later
component. Wiring into existing views waits for those PRs to land.

## Open decisions (not taken here)

1. Outgoing rows carry no amount or time by privacy design; adding them to the journal is a privacy trade-off for the owner.
2. A single approved status machine does not exist; `ActivityStatus` is a documented mapping, not a new state machine.
3. Explorer links need a chain-config host allowlist and an explicit user action before any link ships.
