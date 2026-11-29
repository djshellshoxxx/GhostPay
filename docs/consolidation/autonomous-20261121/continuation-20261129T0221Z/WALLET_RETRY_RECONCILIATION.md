# Wallet retry source reconciliation — PR #606

## Finding and next action

**No new unowned test port is selected from #606.** The original branch is preserved, and current main retains the seven underlying retry scenarios and all **42 selected non-message safety assertion occurrences** compared in this review. Open draft **#632** retains all four #606 test files byte for byte, including every original warning assertion.

The remaining distinction is narrow: main does not repeat the donor's full warning triple at those seven duplicate-refusal checkpoints. The generic review-guidance sentence is no longer the selected diagnostic for a duplicate. The unknown-outcome and no-false-“Nothing was sent” invariants remain useful, but main already tests them for adjacent retry failures. Those adjacent tests are not claimed to be identical coverage of the seven duplicate-refusal checkpoints.

Keep #606 closed and preserve its original ref. Carry the exact remaining presentation-assertion distinction in the ledger. Any future strengthening should be scoped to the current duplicate-refusal contract and coordinated with current payment/qualification owners; do not blindly port seven old string triples or reopen the whole stack. This audit demonstrates no production defect and does not assign new release work.

## Fresh state and provenance

At **2026-11-29T03:09:50Z**, [PR #606](https://github.com/djshellshoxxx/GhostPay/pull/606) was **closed, unmerged**, at the user-pinned head. A direct branch-ref read at **03:17:40Z** independently confirmed that head remains preserved.

| Object | Exact SHA |
| --- | --- |
| Main read at 03:09:48Z | `0934ea094cb1db90293b74d2d1e9d9324e09a883` |
| #606 head | `f941ac01fd9464fc881266dcc2d2e1e530d5f15b` |
| #606 tree | `a3f29515f694b70286f4d95e2dbd24172dff0998` |
| #606 parent / #589 head | `697cb7314c323b574bfbb1f102244265046dd93a` |
| Open draft #632, refreshed at 03:17:40Z | `0036fe1656579e0e9551bb9ae07cc63d802fb667` |

#606's parent-to-head change is exactly four test files, an additive ownership entry and a handoff. No production file changes. The four test patches replace seven stale diagnostic expectations with three assertions each: possible prior submission, review guidance and absence of “Nothing was sent.”

The two recorded #606 closure comments explain that #677/#679 ported wallet disclosure onto diverged main, then treated the warning correction as obsolete under the newer journal. This review checked actual source rather than relying on that label. Fresh PR metadata confirms #677 and #679 are merged; their exact heads are both ancestors of current main. #589 itself remains closed and unmerged.

Current main has not changed since the applicable `AGENTS.md`, `STOP_WORK_20261125.md`, workflow and handoff instructions were read. The ten product exclusions remain binding.

## Exact file preservation in #632

[PR #632](https://github.com/djshellshoxxx/GhostPay/pull/632) is an open draft continuing #630/#606/#589. Its original scope is Firefox reflow qualification. A Git ancestry check proves #606 head is an ancestor of #632. These files are exact, independently compared blobs:

| Test file | #606 and #632 blob | Main blob |
| --- | --- | --- |
| `apps/web/e2e/flows.spec.ts` | `f18fe0c781cda0fada63c839636b1cdbaa5543a5` | `ce1d051e2aa129deea663f7ecdce45546c374f36` |
| `apps/web/e2e/devnet-journey.spec.ts` | `6d0940853188b61141df4be782b56be0df48db3c` | `3bc94cb1fe18e32ebf2594d33ecfcea6581ded37` |
| `apps/web/e2e/pages-devnet.spec.ts` | `f96cc1d47244c6d3c4ca8e8db1ced6cf6a70eda2` | `6c3358105d21bfea5c6284a6f1657c80405640e0` |
| `apps/web/src/views/Pay.test.tsx` | `4267c9e979e66116b8ff33255aeccc75e37e99f6` | `2c28c1bc2420446a2eebaff9ea7d1d2804b8f180` |

This establishes source preservation, not approval or qualification of the broader stack, and not exclusive ownership of all four inherited files.

## Seven-scenario comparison

The source proof aligns each donor test with the same current-main scenario and checks selected send-count, journal, nonce, balance, receipt and clearing assertions as literal source occurrences.

| Scenario | Retained selected assertion occurrences | Current difference |
| --- | ---: | --- |
| Late wallet hash across seller-session/account/provider changes; confirmed clearing | 8 | Current privacy checks further scope hash visibility to renewed account/chain authorization. Duplicate refusal checks the previous-attempt diagnostic. |
| Devnet payment, reload and duplicate refusal | 8 | Browser-profile journal diagnostic replaces the old tab-specific expectation; single send and chain-state checks remain. |
| Reload while a payment is pending; mined exactly once | 2 | Single send, pending block and subsequent nonce progression remain in the scenario. |
| Pages native payment, reload and duplicate refusal | 6 | Single send, payer nonce and recipient balance assertions remain. |
| Same-nonce cancellation must not confirm a payment or allow duplicate retry | 10 | Cancellation/non-payment assertions remain; warning detail differs. |
| Wallet rejection, followed by blocked retry | 6 | Zero sends/hashes, unchanged nonce/balance and no discovered payment remain. |
| Unit: rejection, blocked blind retry and explicit clearing | 2 | First retry leaves provider send count at one; explicit clearing permits a second request. |

These are **42 selected assertion occurrences, not 42 distinct tests or a full assertion-equivalence claim**. All seven current tests remain; no assertion selected for this safety comparison was missing. Full selected expressions and exact test-block hashes are in `SOURCE_COMPARISON.json`.

## Why the literal warning triple is not a current port

Current `wallet.ts`, blob `c081fce4d09c2fb6d16f0fa52776ddc614e46b82`, places `beginAttempt` before provider invocation. A duplicate refusal therefore does not invoke the provider or the `onWalletRequest` callback. The callback is notified only after the provider call begins. This preserves the actual-handoff distinction underlying #589/#606.

Current `Pay.tsx`, blob `1b54bddd02e71c8e8a1490259f17b787bd81268d`, checks the recorded payment attempt when handling a failed retry. `refusedAfterEarlierRequest` selects the unknown-outcome wrapper, but maps a known duplicate to its dedicated journal diagnostic. The current English catalog, blob `b3e1a921cdb3969d16e699087893d75c3a133173`, distinguishes:

- The unknown-outcome wrapper: review the wallet and chain before explicitly clearing; do not send blindly.
- The duplicate diagnostic: a previous attempt exists in this browser profile; check its outcome before clearing.
- The fallback review diagnostic: the donor's older “recorded transaction outcome” sentence.

The third item is not the selected detail for a known duplicate. Reintroducing the full old triple would assert obsolete message selection. No change to the current production classifier is justified by this comparison.

The other two donor assertions are safety concepts, not obsolete prose. Current `Pay.test.tsx` explicitly preserves an unknown-outcome warning, review guidance, no false “Nothing was sent” statement and a single provider send for native and ERC-2612 retries whose dry run fails. It also covers invoice expiry before retry and an unknown payment outcome after confirmed token approval. `transactionOutcome.test.ts`, blob `cbc450ac43d47998c2e2c07c2bb486e13f1e8ac4`, independently checks phase/diagnostic rendering without false not-sent claims.

**Precise residual:** at the seven duplicate-refusal sites, main generally checks the dedicated diagnostic substring. That can be less specific than asserting the wrapper and no-false-reassurance property at that exact stage. The adjacent retry matrix does not erase this distinction. It is possible presentation-test strengthening, preserved in source through #632, rather than evidence of missing payment behavior or an established new unowned recovery candidate.

## Ownership and bounded open-PR comparison

This review reused the recorded **175-PR snapshot** in `census/final-delta-20261129T0302Z/open-prs-175.json`; it is an input snapshot, not a global progress total. The current path map includes newer Pages owners #772, #770, #784 and #789, Pay presentation #766 and the owner-scoped manifest/permit work in #720. #592 remains explicitly held. Existing owners were not modified or reassigned.

The active atomic claim relevant to Pay concerns manifest read-back arguments. It does not itself claim the duplicate-warning test. The main ownership record also documents the completed #677/#679 disclosure port, with journal internals and unrelated error work explicitly separated. #632's inherited source proves preservation; its reflow scope must not be inflated into exclusive whole-file ownership.

A bounded non-fetching object pass mapped the four paths across the snapshot, read **55 cached distinct file blobs**, and found exact #606 warning triples in #632. Six requested paths were absent from older trees. Sixteen path entries refer to eight uncached unique blobs and were left uninspected. Consequently this report makes **no exhaustive absence or uniqueness claim** over all open PR source. The positive four-file equality and ancestry proof for #632 is complete and does not depend on those gaps.

An earlier individual-object scan stalled during a lazy fetch and was interrupted. No result is claimed from that attempt; the saved bounded map and source proof come from the replacement read-only pass.

## Deliverables and limits

- `SOURCE_COMPARISON.json`: exact donor patch, four-file equality, seven scenario mappings, 42 retained selected assertions, current runtime/catalog excerpts and ancestry checks.
- `OPEN_PR_BLOB_MAP.json`: snapshot-based object lookup inputs/results.
- `OPEN_PR_EQUIVALENTS.json`: readable file blobs, warning evidence and explicit uninspected/absent entries.
- `RECONCILIATION_PROOF.json`: live API observations, scoped disposition and next action.

No runtime tests, browser runs, chain calls, source edits, remote comments, ref updates, merge, lease operation or deployment were performed. Historical #606 validation is retained as history and is not asserted to have run again. This review neither revives an excluded product nor declares the broader original branch or qualification stack complete.
