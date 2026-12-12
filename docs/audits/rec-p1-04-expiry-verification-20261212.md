# REC-P1-04 verification: invoice expiry and late payments in the seller ledger (2026-12-12)

Source-pinned on `origin/main` `803cddea11fe54f4c7357660c17f4b9e41b58ca2`. Scope: the REC-P1-04 row of [fund-recovery-register-20261203.md](fund-recovery-register-20261203.md). This is a source trace plus existing test runs. It is not an independent audit, not a new qualification, and not a claim that the seller ledger is complete.

## Question

Does the seller ledger show a payment that arrives after invoice expiry as a late payment, distinct from an on-time payment, without counting it toward the invoice?

## Source trace

| Path | What it does | Evidence |
|---|---|---|
| `apps/web/src/components/ReconciliationLedger.tsx` (around lines 745-760) | A linked observation whose verified `blockTimestamp` is at or after `invoice.expiresAt` is shown as late (`ledger.late.verified` / `ledger.late.accepted`), not as an on-time match. Unlinked observations are shown as `ledger.late.ambiguous` unless a proposal names this invoice. | source read at the pinned commit |
| Same file (around lines 787-799) | An expired invoice with no linked observation shows the `ledger.late.expired` notice. | source read at the pinned commit |
| `apps/web/src/components/ReconciliationLedger.tsx` late decision flow | Accepting a late payment requires current complete scan evidence and a fresh verification; acceptance is shown as a distinct state, not as an on-time match. | `ReconciliationLedger.invoices.test.tsx` lines 285-337 |
| `packages/merchant-ledger/src/reconcile.ts` (lines 138-164) | Counts a payment only when `observedAt < expiresAt`; a payment at or after expiry is recorded as late and not counted; a NaN time fails closed. Used by the CLI export path (`packages/cli/src/run.ts`, `packages/cli/src/commands/export.ts`). | `merchant-ledger/src/ledger.test.ts` lines 156-170 |
| `packages/invoice-schema/src/expiry.ts` | `checkExpiry` compares a caller-supplied clock to `expiresAt`. Documented as advisory client-side policy (ADR-0003), not enforced on-chain. | source read at the pinned commit |

## Existing tests run

Commands run in a fresh clone at the pinned commit after `npm ci --ignore-scripts --no-audit --no-fund` (exit 0) and `npm run build:libs` (exit 0).

| Command | Exit | Result |
|---|---|---|
| `cd apps/web && npx vitest run src/components/ReconciliationLedger.invoices.test.tsx src/test/system-invariants/lifecycle.regressions.test.ts src/views/Scan.caughtUp.test.tsx src/lib/reconciliationVault.test.ts --coverage=false` | 0 | 4 files, 62 tests passed |
| `cd packages/merchant-ledger && npx vitest run --coverage=false` | 0 | 3 files, 36 tests passed |

Not run: the full web suite, the full CI suite, Anvil-backed tests, and any real-browser or two-tab test.

## Status

REC-P1-04 is **partly resolved in source for observed on-chain payments**, with the following limits that remain open:

1. Expiry is still a client-clock check (`checkExpiry`). A payer's or seller's wrong clock can change what is shown. Advisory by design (ADR-0003).
2. The earlier register statement that the router stores no invoice identity was not re-verified here, so the router-level late-payment join stays unverified.
3. The browser late-payment path was verified through component and lifecycle tests, not through a real chain or a real browser run.

No source or test file was changed by this verification.
