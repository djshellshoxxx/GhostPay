# REC-P1-04 late-payment and expiry qualification on a real local chain (2026-12-10)

Worker: Antigravity (session `bd7f2e97`). Branch `test/rec-p1-04-late-expiry-qualification-20261210`, base main
`3cdb8da1f0bd8988d3c6de13e31575b199557095`. Test and evidence only; no product, contract, dependency or workflow change.

## Gap closed

#928 (lane B) re-traced `REC-P1-04` and recorded two remaining limits: the seller-side late-payment and reorg journeys
ran only against a simulated chain with mocked RPC, and the create-form advisory (`views/CreateInvoice.tsx`,
`ledger.late.beforeCreate`) had no test. This branch adds both. It does not edit the register row or `HANDOFF.md`
(#928 owns those edits); the register owner can cite this file.

## Tests added

`apps/web/src/lib/erc20LatePayment.anvil.test.ts` uses the compiled `GhostPayRouter`, `ERC5564Announcer` and token on
anvil, real block times (`evm_setNextBlockTimestamp`), the app scanner (`runScan`) and the reconciliation vault:

1. A router payment whose deadline is the latest the app ever names (`expiresAt - 1`, `pay.ts` `lastPayableSecond`),
   mined in a block at `expiresAt`, reverts, moves no tokens, produces no scan match and leaves the invoice `unlinked`.
2. The same deadline mined at `expiresAt - 1` succeeds and is one `exact` proposal; confirming gives `equal`.
3. A client that ignores expiry pays the exact net at block time `expiresAt`. While pending, no proposal is made and
   a late acceptance is refused. Once verified, the proposal is `ambiguous`/`late-observation` with only this invoice.
   A direct save carrying the digest and an ordinary confirmation are both refused. Only `acceptLate: true` on
   verified evidence links it (records `lateAcceptedAt`, summary `equal`). A rescan does not credit it twice.
4. After an accepted late payment, `evm_revert` plus a longer replacement chain removes the transaction. The Scan view's
   reorg path (`invalidateFrom` with real canonical hashes) marks the record `invalidated-after-reorg`, keeps the
   original late decision as history and returns the invoice to `unlinked`.

`apps/web/src/views/CreateInvoice.lateAdvisory.test.tsx`: the advisory is a security key. It renders without user
action inside the form as a `notice-warn` note, ahead of the submit button. It makes no "unpaid"/"safe to replace"
claim, and it stays in reviewed English under the `es`, `ja` and `ar` catalogs.

## Evidence (local, this VM; anvil 1.10.1, forge build with solc 0.8.28)

- `ANVIL_BIN=$(command -v anvil) REQUIRE_ANVIL=1 npx vitest run src/lib/erc20LatePayment.anvil.test.ts src/views/CreateInvoice.lateAdvisory.test.tsx`: 10/10 passed.
- Negative controls (reverted after the run): in `reconciliation-portable.ts` `proposeInvoiceMatch`, changing `>= expiresAt` to `> expiresAt` failed the two late-payment tests. Removing the advisory `Notice` from `CreateInvoice.tsx` failed the four render tests.
- Typecheck, lint and related suites: see the PR body for exact commands and results.

## Limits that remain

- CI pins anvil v1.8.5; this run used anvil 1.10.1.
- Reorg detection here is driven by the test through `invalidateFrom`, as `Scan.tsx` `onReorg` does. The scanner's
  own checkpoint-hash reorg detection is not exercised by this file.
- Browser (Playwright) late-payment specs were not run here. Invoice expiry is still a client-clock check plus the
  router deadline. The router stores no invoice identity, and nothing is cancelled on chain. Refunds (`REC-P1-05`)
  are out of scope.
