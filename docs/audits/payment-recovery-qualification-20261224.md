# Payment recovery qualification: REC-P1-04 and REC-P1-07 (2026-12-24)

This records what a recovery matrix on a real local chain showed about late payments (REC-P1-04) and about interrupted
sweeps, backup round trips, reorgs and wrong chains (REC-P1-07). It adds evidence to
[the fund recovery register](fund-recovery-register-20261203.md), which another lane holds and which this work did not
edit.

It is a self-run, AI-assisted qualification. It is not an audit. It used local anvil chains and synthetic keys only: no
testnet, no public RPC, no real funds.

## Result

| Item | Result |
|---|---|
| Matrix | 82 of 82 cases pass at `c3cdf8b6a`, none skipped or retried |
| Second payment | none in any case that shares a browser profile or a restored backup; two payer profiles without one can both pay (T4a), and the seller sees both |
| False "paid" | none after a reload or a status check. A page that was already open can keep saying "included" after a reorg: checkout HD-6, sweep HD-3 |
| Balances | exact to the wei, gas included, in every case that moves money |
| Lost key | none |
| Lost observation | one open defect: HD-1, an RPC that switches chain during a scan |
| Defects fixed here | 12, each with a test that failed first |
| Defects open | 13, in files held by other lanes, each with a failing test and a patch |

**Update 2026-12-30:** HD-2 is fixed. HD-1 was only partly fixed by the first change (#1297): a chain switch during a
reorg check could still invalidate a saved payment. #1325 closes that, apart from the limits it lists (one RPC behind a
mixed pool is not covered). The scan now confirms the network before it changes a saved payment or
says that it finished. W2b and W2c check this strictly and pass on a local chain. The notice for HD-10 now
names “Remove registration”, and E4c checks it. HD-9 is gone as well, and E2 checks it. The table above and the results
below stay as they were recorded.

**REC-P1-04 (late payment after expiry): evidence complete.** Payments before, at and after expiry are told apart by
block time, a late one is never credited without the seller's decision, and the seller can find it, sweep it and decide
about it. The remaining open items (HD-9, HD-10) are advice texts.

**REC-P1-07 (interrupted sweep, backup round trip, reorg, wrong chain): evidence complete, not closed.** Every part is
now demonstrated in the browser, but HD-1, HD-3, HD-4 and HD-6 are real defects in this area. HD-1 matters most: a saved,
verified payment is marked as reorged for good in that browser profile although nothing happened to it. Money and keys
are safe, and a ledger backup made before the switch restores the record in a new profile. Close this row when those four
have landed and the matrix reports them as no longer seen.

## Run it again

```bash
bash apps/web/e2e/recovery-matrix/run.sh
```

It needs Foundry v1.8.5 on `PATH`, `packages/contracts/lib`, and the libraries built (`npm ci --ignore-scripts && npm run
build:libs`). It deploys the contracts once, builds the Pages site once, then gives every case its own anvil. About 7
minutes with 3 workers on 4 cores.

The command fails when a case fails, is skipped, is retried, is missing from `cases.json`, or has a doubled ID. It also
refuses a library build that is older than its source, a port that something else uses, and sources that change during
the build. Any Playwright argument, such as `--grep '\[S4\]'`, runs a part and is reported as a partial run.

Known defects are printed under the result (`known open defect HD-1: ... [W2b]`), so a green run does not read as "nothing
is wrong". Once a fix lands the line changes to `defect no longer seen, tighten the case and close it`.

## From the request to the cases

| Asked for | Cases |
|---|---|
| Crash or closed tab before handoff | P1, S1, C5a, C5b, C5d |
| Crash or closed tab after handoff | P2a, P2b, T1b, S2, B1d, B2b |
| Crash or closed tab after broadcast | P3a, P3b, S3, S3b, B1c, B2 |
| Lost RPC response | P4a, P4b, P4c, P4d, S4 |
| Replacement and cancellation | R1, R1b, R2, R3, R3b, S4b, S5a, S5b, S5c |
| Reorg out and back | R4a, R4b, R4c, R5a, R5b, S6a, S6b |
| Two tabs | T1a, T1b, T2a, T2e, T3a, T3b, T3c |
| Two profiles | T2b, T2c, T2d, T4a, T4b |
| Wrong chain on restore, scan and sweep | W1, W1b, W2a, W2b, W2c, W3a, W3b, W3c |
| Corrupt or partial storage | C1a to C1e, C2a to C2c, C3a to C3c, C4a, C4b, C5a to C5d |
| Fresh profile from seller and payer backups | B1, B1b, B1c, B1d, B2, B2b, B3, T4b, E4 |
| Payment before, at and after expiry | E1, E1b, E2, E3a, E3b, E4, E4b, E4c |

## Cases

All files are in `apps/web/e2e/recovery-matrix/`. "Covered before" names the closest test that already existed; most
cases had only unit tests or a mocked RPC. "Before the fixes" is the same matrix run on the base commit `211f0f8ef`, "Now"
is `c3cdf8b6a`. "Open" means that the case passes and also shows a known defect, listed further down. T2a stops on the base
commit because it checks for the second nonce read that fix 3 added; the behaviour it covers was right before.

### `payer.matrix.ts`: Payer interrupted before handoff, after handoff and after broadcast; lost replies

| ID | Case | Covered before | Before the fixes | Now |
|---|---|---|---|---|
| P1 | a crash before the wallet is asked sends nothing and records nothing; the reopened profile pays exactly once | `system-invariants.spec.ts` (mocked), `walletJournal*.test.ts` (unit) | pass | pass |
| P2a | a payment approved in the wallet after the tab was killed stays "unknown", is never paid twice and is found by the seller | `c07-durable-attempts.spec.ts` (mocked), `erc20Interrupted.anvil.test.ts` (library) | pass | pass |
| P2b | a wallet request that died with the tab sends nothing; the invoice stays guarded and a new invoice is paid once | `pages-devnet.spec.ts` g (rejection, page stays open), `Pay.test.tsx` (jsdom) | pass | pass (open: HD-11) |
| P3a | a browser killed while the payment is pending shows it as pending, never as paid, until the chain includes and confirms it | `devnet-journey.spec.ts` (reload only, no balances) | pass | pass |
| P3b | a browser killed after inclusion keeps the hash; the reopened profile re-checks it on the chain and refuses to pay again | `pages-devnet.spec.ts` c (reload only, no status check) | pass | pass |
| P4a | a wallet that broadcasts but answers with an error leaves the payment "unknown", not failed and not paid; no retry pays twice | `erc20Interrupted.anvil.test.ts` (library), `walletJournal.test.ts` (unit) | pass | pass |
| P4b | an RPC lost right after broadcast keeps the hash and claims nothing; once it is back the same payment is confirmed, not repeated | `core-journey.spec.ts`, `flows.spec.ts` (mocked) | pass | pass |
| P4c | a wallet that broadcasts and never answers, or answers with a bad hash, blocks only that invoice; each invoice is paid once | `flows.spec.ts` (mocked, no bad hash) | pass | pass |
| P4d | an RPC that does not know the mined payment yet never reports it as included; it shows as included once the RPC catches up | `payExec.test.ts` (unit) | pass | pass |

### `sweep.matrix.ts`: Seller sweep interrupted, lost reply, replaced, cancelled or reorged

| ID | Case | Covered before | Before the fixes | Now |
|---|---|---|---|---|
| S1 | a sweep reviewed but not signed leaves nothing behind after a crash, and one new sweep moves the funds | none for a crash between review and signature | pass | pass |
| S2 | a signed sweep that never reached the network survives a crash as unknown, and one replacement at the same nonce moves the funds | `c12-sweep-safety.spec.ts`, `sweep.spec.ts` (mocked) | pass | pass |
| S3 | sweeps pending when the browser crashes stay locked, and each is mined once and settled by a status check | `sweep.spec.ts` (mocked) | pass | pass |
| S3b | while a sweep is pending, another browser with the same keys refuses to sign a second one | none | **fail** | pass |
| S4 | when the RPC runs the sweep but its reply is lost, an error or never comes, the outcome stays unknown until a status check finds it | `sweep.test.ts` (unit), `sweep.spec.ts` (mocked) | pass | pass (open: HD-7) |
| S4b | a replacement to another wallet is refused while the node holds the first sweep, and the first one settles | `c12-sweep-safety.spec.ts` (mocked), `sweep.test.ts` (unit) | pass | pass |
| S5a | a pending sweep that drops out of the network is replaced at the same nonce, and only the replacement moves the funds | `sweep.test.ts` (unit), `Sweep.test.tsx` (jsdom) | pass | pass (open: HD-8) |
| S5b | a pending sweep cancelled from another wallet is never shown as included, and after finality one new sweep moves the funds | `sweep.test.ts` (unit); payer side only in `replacement-recovery.pages-devnet.spec.ts` | pass | pass |
| S5c | when the exported key moves the funds elsewhere, the pending sweep ends as replaced and nothing more is signed | `sweep.test.ts` (unit) | pass | pass |
| S6a | a sweep reorged out before its status was checked stays locked as unknown, and settles once when it is mined again | `sweep.test.ts` (unit) | pass | pass |
| S6b | a sweep reorged out after it was seen on chain is still on record after a crash, and the returned funds are swept again exactly once | none | pass | pass (open: HD-3, HD-4) |

### `reorg.matrix.ts`: Payment replaced, cancelled, reorged out and back

| ID | Case | Covered before | Before the fixes | Now |
|---|---|---|---|---|
| R1 | speed-up mined while the payer browser was dead: the payer finds it by its new hash, the seller is credited once for the replacement | `replacement-recovery.pages-devnet.spec.ts` (payer side only) | pass | pass |
| R1b | speed-up mined while the checkout tab stays open: the tab never calls the lost original included, and the new hash can be linked in that same tab | none | pass | pass |
| R2 | cancellation mined while the payer browser was dead: nobody sees a payment, and the same browser then pays a new invoice exactly once | `replacement-recovery.pages-devnet.spec.ts` (no follow-up payment) | pass | pass |
| R3 | an unrelated transfer took the nonce of the payment: only the real replacement can be linked, the invoice stays open and is then paid once | `attemptStatus.test.ts` (unit) | pass | pass |
| R3b | the payment of another invoice took the nonce: only that invoice is credited, the displaced one stays open for both sides | none | pass | pass |
| R4a | payment reorged out before it was final: the saved attempt and the seller ledger withdraw it, and a new invoice paid with the freed nonce makes the old payment impossible | `pages-devnet.spec.ts` (seller side), `erc20Interrupted.anvil.test.ts` (library) | pass | pass (open: HD-6) |
| R4b | final payment, linked and with a signed receipt, reorged out for good: nothing credits it any more, it cannot be swept, and a new payment of the same invoice counts once | `core-journey.spec.ts` (simulated chain) | pass | pass (open: HD-6) |
| R4c | payment saved to the ledger without a registered invoice, then reorged out at exactly the final depth: the rescan marks the saved record invalid | none | **fail** | pass |
| R5a | payment moved to a later block by a reorg before it was final: one payment, confirmations count from the new block, and it is swept once | `reconciliationVault.invoices.test.ts`, `scanClient.checkpoint.test.ts` (unit) | pass | pass |
| R5b | final linked payment reorged out, then broadcast again: unknown while it is out, credited once after the new block is final and the seller confirms again | `reconciliationVault.invoices.test.ts` (unit) | pass | pass (open: HD-6) |

### `tabs.matrix.ts`: Two tabs and two profiles

| ID | Case | Covered before | Before the fixes | Now |
|---|---|---|---|---|
| T1a | two tabs of one payer press Send together: one payment is made and the refused tab can follow it | `c07-durable-attempts.spec.ts` (mocked) | pass | pass |
| T1b | the paying tab is closed while its wallet still asks: the other tab keeps refusing, the late approval is the only payment | none for a late approval after the tab closed | pass | pass |
| T2a | a second tab of one seller is already signing when the first tab broadcasts its sweep: it stops, and both tabs can confirm the one sweep | `sweep-two-page.spec.ts` (mocked), `state.sweep.multitab.test.ts` (simulated tabs) | see note | pass |
| T2b | a second seller profile signs a sweep it reviewed before the first profile swept: nothing is sent | `sweep.test.ts` (unit) | pass | pass |
| T2c | two seller profiles both signed nonce 0: only one sweep can land, the other profile ends at "Replaced on chain" and can sweep again | `sweep.test.ts` (unit) | pass | pass |
| T2d | a second seller profile acts while the first sweep is still pending: no second sweep is broadcast | none | **fail** | pass |
| T2e | two tabs of one seller hand over their sweeps in the same moment: one sweep is broadcast, and the refused tab points at that one | `state.sweep.multitab.test.ts` (simulated tabs) | pass | pass (open: HD-5) |
| T3a | one tab sweeps while the other is still scanning: the scan completes and cannot start a second sweep | none | pass | pass |
| T3b | one tab registers invoices while the other saves its scan: every invoice and the payment are kept | vault unit tests | pass | pass |
| T3c | two tabs scan at the same time: one keeps its result, the other says so and continues from the saved work | scan vault unit tests | pass | pass |
| T4a | two payer profiles without a shared backup both pay one invoice: the seller finds both, never as one equal payment, and can sweep both | `erc20Reconcile.anvil.test.ts` (library, ERC-20) | pass | pass |
| T4b | a second payer profile that restored the payer backup first refuses the paid invoice, for any account and after a restart | `WalletAttemptsBackup.test.tsx` (jsdom) | pass | pass |

### `storage.matrix.ts`: Corrupt or partial storage

| ID | Case | Covered before | Before the fixes | Now |
|---|---|---|---|---|
| C1a | a truncated browser copy of the payment journal blocks a second payment and is kept; the payer backup recovers the hash in a new profile | `walletJournal.adversarial.test.ts`, `duplicateAttemptJournal.durable.test.ts` (unit) | pass | pass |
| C1b | a truncated database copy of the payment journal blocks a second payment and is kept; the payer backup recovers the hash in a new profile | unit, as C1a | pass | pass |
| C1c | damage to both copies of the payment journal blocks a second payment and is kept; the payer backup recovers the hash in a new profile | unit, as C1a | pass | pass |
| C1d | a lost browser copy of the payment journal is rebuilt from the database copy and still blocks a second payment | unit, as C1a | pass | pass |
| C1e | an outdated browser copy, from before the payment, of the payment journal is rebuilt from the database copy and still blocks a second payment | unit, as C1a | pass | pass |
| C2a | a truncated browser copy of the sweep journal keeps signing off; the reviewed recovery brings the pending sweep back and it settles once | `sweepJournalSalvage.test.ts` (unit) | pass | pass |
| C2b | a truncated database copy of the sweep journal keeps signing off; the reviewed recovery brings the pending sweep back and it settles once | unit, as C2a | pass | pass |
| C2c | with both copies of the sweep journal truncated, recovery cannot bring the lock back, and a second sweep is still refused while the first is pending | none for the second sweep | **fail** | pass |
| C3a | a truncated seller vault is refused and kept; the keystore file finds the payment and sweeps it exactly after the seller deletes that vault | `pages-devnet.spec.ts` f (damaged file, not the stored vault) | pass | pass (open: HD-12) |
| C3b | an altered seller vault is refused and kept; the keystore file finds the payment and sweeps it exactly after the seller deletes that vault | `keyVault.test.ts` (unit) | pass | pass (open: HD-12) |
| C3c | a saved vault record that is not even text turns sweeping off in that profile, and the keystore file sweeps the exact amount in a new one | none | pass | pass |
| C4a | a damaged scan checkpoint stops scanning until the seller clears it; the stored ledger stays byte for byte, and a new scan finds, credits and sweeps the one payment | `Scan.privateCheckpoint.test.tsx` (jsdom) | pass | pass |
| C4b | a damaged payment ledger blocks the scan result, is exported unchanged and discarded by the seller, then the payment is found and swept once | `ReconciliationLedger.recovery.test.tsx` (jsdom) | pass | pass (open: HD-13) |
| C5a | when browser storage is full at Send, the wallet is never asked; after storage works again the same Send pays exactly once | `walletJournal.adversarial.test.ts` (unit) | pass | pass |
| C5b | when the browser refuses its database at Send, the wallet is never asked; after storage works again the same Send pays exactly once | unit, as C5a | pass | pass |
| C5c | when browser storage is full as a sweep is signed, nothing leaves the page and the lock stays; the seller re-reads it and signs that same nonce once | `state.sweep.test.ts` (unit) | pass | pass |
| C5d | when the browser refuses its database as a sweep is signed, nothing is signed or recorded, and the same sweep works once the database is back | `state.sweep.multitab.test.ts` (unit) | pass | pass |

### `restore.matrix.ts`: Restore into a fresh profile, and a wrong chain on restore, scan and sweep

| ID | Case | Covered before | Before the fixes | Now |
|---|---|---|---|---|
| B1 | the seller browser is gone: keystore and ledger backup in a new profile find the unswept payment, verify it once and sweep it once | `pages-devnet.spec.ts` f (payment already swept) | pass | pass |
| B1b | only the master backup is left: a new profile loads it with a new invoice signer, finds the real payment and sweeps it once | `stealth-archive-recovery.spec.ts` (mocked) | pass | pass |
| B1c | a sweep is still pending when the browser dies: the restored profile must not sign a second one, and the first one alone moves the money | none | **fail** | pass |
| B1d | a signed sweep never reached the network before the browser died: the restored profile sweeps once and the old signature is worthless | none | pass | pass |
| B2 | the payer browser is gone: the restored attempts file refuses the paid invoice for every wallet account, resolves its outcome, and still lets another invoice be paid | `flows.spec.ts` (mocked) | pass | pass |
| B2b | the wallet broadcast but never answered: the restored file still blocks the invoice, says the outcome is unknown, and the seller finds the one payment | none | pass | pass |
| B3 | one payment's key file works without GhostPay: it opens only that address, another signer empties it, and the app then refuses to sweep it again | `erc20Recovery.anvil.test.ts` (library), `individual-stealth-export.spec.ts` (mocked) | pass | pass |
| W1 | the restored seller profile gets an RPC of another chain: nothing is scanned, the ledger refuses the wrong network, and the right RPC finishes the restore | `c09-encrypted-history-reconciliation.spec.ts` (mocked) | pass | pass |
| W1b | the restored payer profile gets an RPC of another chain: the paid invoice stays "outcome unknown" and blocked until the right RPC confirms it | `attemptStatus.test.ts` (unit) | pass | pass |
| W2a | the RPC serves another chain when a saved scan resumes: nothing is read or changed, and the right RPC continues from the same checkpoint | `rpc.test.ts` (unit) | pass | pass |
| W2b | the RPC switches to another chain in the middle of a resumed scan: money and keys survive, the right RPC finds the payment, and only the earlier ledger backup is sure to verify it again | none for a switch inside the 60 s recheck window | pass | pass (open: HD-1) |
| W2c | the RPC switches to another chain during the first scan: nothing foreign is shown as a payment, and resuming on the right RPC still finds and sweeps the real one | none | pass | pass (open: HD-2) |
| W3a | the RPC serves another chain at the balance read or at the review: nothing is signed, and the right RPC sweeps the exact balance once | `Sweep.test.tsx` (jsdom), `rpc.test.ts` (unit) | pass | pass |
| W3b | the signed sweep is handed to another chain: it cannot be used there, the outcome stays unknown across a restart, and one same-nonce replacement moves the money | none | pass | pass |
| W3c | the status of a mined sweep is asked on another chain: it stays unresolved and blocks a new sweep, then the right RPC reports it included | `sweep.test.ts` (unit) | pass | pass |

### `expiry.matrix.ts`: Payment before, at and after expiry

| ID | Case | Covered before | Before the fixes | Now |
|---|---|---|---|---|
| E1 | a payment mined in the last payable second is on time, and the seller who returns after expiry can link, receipt and sweep it | `pages-devnet.spec.ts` c, d (paid long before expiry) | pass | pass |
| E1b | a replacement paid on time can be linked by hand although an older invoice for the same amount expired unpaid | none | **fail** | pass |
| E2 | a payment mined exactly at expiry is late: no receipt, no credit before the seller accepts it, exactly one credit after | `pages-devnet.spec.ts` (accept button and reorg wording only) | pass | pass (open: HD-9) |
| E3a | a payment sent in time but mined at expiry reverts: the payer keeps the money, sees that, and pays the replacement once | `core-journey.spec.ts` (simulated chain) | pass | pass |
| E3b | money sent after expiry around the app is never on time: a router call waits for a decision, extra ETH adds no credit, a bare transfer is a claim at most, and all of it can be swept | `pages-devnet.spec.ts` f (plain top-up, not expired) | pass | pass |
| E4 | a seller who was offline until after expiry finds the late payment, can sweep it before deciding, and the decision survives a restore without a second credit or sweep | `core-journey.spec.ts` (simulated chain) | pass | pass |
| E4b | an expired invoice paid twice shows both payments, credits neither as on time, and the seller can accept one of them | none | **fail** | pass |
| E4c | a late payment for an expired invoice is credited to neither that invoice nor its unpaid replacement until the seller withdraws the replacement and accepts it | none | pass | pass (open: HD-10) |

## Defects fixed

Seven matrix cases failed before the fixes: B1c, C2c, E1b, E4b, R4c, S3b, T2d.

| # | What went wrong | Item | Commit | Failing test first |
|---|---|---|---|---|
| 1 | A payment that was on time for a reissued invoice could not be linked to it, because an older invoice for the same amount had expired | REC-P1-04 | `1a11aa0e6` | E1b, `reconciliation-manual-link.test.ts` |
| 2 | Two late payments for one expired invoice blocked each other, so the seller could accept neither | REC-P1-04 | `e790dcbc0` | E4b, `reconciliation-manual-link.test.ts` |
| 3 | A second browser, or one that lost its sweep record, signed a second sweep while the first was still pending | REC-P1-07 | `62b67e6f6` | S3b, T2d, B1c, C2c, `sweep.test.ts` |
| 4 | A payment saved without a registered invoice stayed "verified" after its block was gone | REC-P1-07 | `d6cb9dc9c` | R4c, `reconciliation-manual-link.test.ts` |
| 5 | Scan first, then restore: the backup's invoice link was dropped and the payment was offered for another invoice | REC-P1-07 | `626b4654a` | `reconciliation-import-links.test.ts` |
| 6 | A scan with more than 2,000 payments recorded nothing, on every retry | REC-P1-07 | `a5077e9fe` | `reconciliation-page-cap.test.ts` |
| 7 | Unrelated payments batched with an invoice-priced one were stored and could fill the ledger | REC-P1-07 | `1cc1e8300` | `reconciliation-page-cap.test.ts` |
| 8 | An RPC that reported fewer pending than mined transactions got a sweep signed that could never be mined | REC-P1-07 | `3a112110d` | `sweep.test.ts` |
| 9 | Restoring after a scan kept only one link of an invoice that was paid in parts | REC-P1-07 | `449ccc969` | `reconciliation-import-links.test.ts` |
| 10 | A backup could attach a late link without the seller's decision, which then could not be accepted | REC-P1-04 | `449ccc969` | `reconciliation-import-links.test.ts` |
| 11 | With more than 2,000 payments on screen the seller could not confirm or accept any of them | REC-P1-04 | `449ccc969` | `reconciliation-page-cap.test.ts` |
| 12 | A late payment through a smart wallet, which a scan never verifies, blocked the decision about a verified one | REC-P1-04 | `449ccc969` | `reconciliation-manual-link.test.ts` |

Lane C5 reported 5, 6 and 7, and also the nonce gap behind 3 and 8. An adversarial review of this branch found 9 to 12.
The `reconciliation-*` tests are in
`packages/ux-vault/src/`, `sweep.test.ts` is in `apps/web/src/lib/`. ADR-0026 has the changed link and late rules.

## Defects open, blocked on held files

These files belong to other open work, so the fix is a comment with a failing test and a patch, not a change here. All
patches were applied together in a scratch copy of this branch: in strict mode these 15 cases fail without them (T2e only
when the timing hits) and all pass with them. Severity is about the user, not about who holds the file.

| ID | What goes wrong | Where | Severity | Cases |
|---|---|---|---|---|
| HD-1 | An RPC that switches to another chain during a scan makes a good ledger record look reorged, for good | `lib/scanClient.ts` | high, fixed 2026-12-30 (#1297, then #1325) | W2b |
| HD-2 | A first scan that ends on another chain says "Finished. 0 payments found" | `lib/scanClient.ts` | medium, fixed 2026-12-30 | W2c |
| HD-3 | A sweep that was reorged out still says "Included on chain", with no way to check it again | `views/Sweep.tsx`, `lib/sweep.ts` | medium | S6b |
| HD-4 | A new sweep at the nonce of a reorged one drops the old hash from the record | `lib/sweepAttemptStore.ts` | low | S6b |
| HD-5 | Two tabs sweeping in the same moment: the refused one can call the intact record invalid | `lib/sweepAttemptStore.ts` | low | T2e |
| HD-6 | An open checkout tab still says "included in block" after the payment was reorged out | `views/Pay.tsx`, `components/WalletAttempts.tsx` | medium | R4a, R4b, R5b |
| HD-7 | The "may already have been broadcast" alert stays next to "Included on chain" | `views/Sweep.tsx` | low | S4 |
| HD-8 | After a replacement the card still says that the RPC reports no recorded transaction | `views/Sweep.tsx` | low | S5a |
| HD-9 | The stored record asks for another scan although the late decision is already on offer | `components/ReconciliationLedger.tsx` | low, fixed 2026-12-30 | E2 |
| HD-10 | The notice about two open invoices recommends a manual link that is always refused | `components/ReconciliationLedger.tsx`, locales | low, fixed 2026-12-30 | E4c |
| HD-11 | A payer whose request died is not told that a new invoice is the way on | locales | low | P2b |
| HD-12 | A sweep refused by a damaged saved vault does not say how to get past it, nor does the delete dialog | locales | low | C3a, C3b |
| HD-13 | The alert about a damaged ledger does not name the button that repairs it | locales | low | C4b |

The half of HD-3 in `lib/sweep.ts` is in an owned file, but it has no effect without the view, so both halves stay in one
patch.

## Limits

- The matrix pays and sweeps ETH. ERC-20 recovery has library tests (`erc20*.anvil.test.ts`), no browser matrix.
- Chromium only, one RPC provider, direct sweeps only. Relayed sweeps, the indexer and a second RPC are not in the matrix.
- "Storage full" and "database refused" are faults injected into the page. The disk was not full.
- anvil estimates gas on the pending block, geth on the latest one. Cases about a second sweep answer that one call like
  geth, or anvil itself would refuse the sweep.
- Two payer profiles that share no backup can both pay one invoice (T4a). Nothing on this chain layer prevents that. The
  seller sees both payments and can sweep both.
- Sweep locks are in no backup. A restored seller profile relies on the RPC's pending count, so a pending sweep that the
  RPC does not know can still be signed again. Both use one nonce, so only one can move the funds.
- A sweep whose nonce was used by another transaction stays "unknown" until that is final. That is on purpose.
- Late acceptance is a local decision. It never produces an on-time receipt.
- If a late payment also fits an unpaid replacement invoice, the seller has to withdraw the replacement's registration
  first (E4c, HD-10).
- More than 2,000 stored payments that each match a registered invoice can still fill the ledger.
- Restoring a backup first and scanning later can still leave a late link without a decision. The other order is fixed
  (row 10).
- A payment journal that cannot be read blocks that browser profile. The way on is a new profile and the payer backup.
- An attempt without a hash has no status check. Only the wallet can tell.
- Two empty block reads in a row are shown as a reorg (`attemptStatus.ts`). It fails closed.

## Other checks

Run locally with Foundry v1.8.5, solc 0.8.28 and `REQUIRE_ANVIL=1`. The unit suites ran before the last commits, which only
change test files and docs. CI has not confirmed them yet.

| Check | Result |
|---|---|
| `npm test -w packages/ux-vault` | 914 passed |
| `npm test -w packages/cli` | 1139 passed |
| `npm test -w @ghostpay/web` | 6422 passed, 1 expected failure, 1 skipped (Bitcoin regtest, needs a live `bitcoind`); second config 35 passed |
| Typecheck and lint of the three workspaces | clean |
| `BROWSER_DEVNET_MODE=pages bash scripts/beta/browser-devnet.sh` | 22 passed |
| `bash scripts/scan-secrets.sh`, `bash scripts/check-actions-pinned.sh`, `node scripts/agent/package-map.mjs --check` | clean |

Coverage thresholds are unchanged and met. The skipped test and the expected failure were there before and do not belong to
these items.
