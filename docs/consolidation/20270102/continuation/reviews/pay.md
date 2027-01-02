# Checkout and journal review for [#1392](https://github.com/djshellshoxxx/GhostPay/pull/1392)

GP-0102B-REV-A · 2 January 2027 · isolated branch `review/0102b-review-a` · independent AI source review

**Recommendation** · Address the mixed failure sequence and the stale checkout notice before integration. Recheck the composed revision against current main. This report records the donor state only.

| Object | Pin |
|---|---|
| Main and sole parent | [713a47beb603a12bf8d5db144301fd0796528328](https://github.com/djshellshoxxx/GhostPay/commit/713a47beb603a12bf8d5db144301fd0796528328) |
| Source | [e6f22ce84144212a0b1f53a904e22192867abd27](https://github.com/djshellshoxxx/GhostPay/commit/e6f22ce84144212a0b1f53a904e22192867abd27) |
| Source tree | `be5a4f6f910304baab98feb6385789b231a29890` |
| Claim registry observed | [206447a5135fbdc462db6f23c51b841057e645b6](https://github.com/djshellshoxxx/GhostPay/blob/206447a5135fbdc462db6f23c51b841057e645b6/claims.json) |

## Findings

1. **A clean read can hide a failed write.** [WalletAttempts.tsx](https://github.com/djshellshoxxx/GhostPay/blob/e6f22ce84144212a0b1f53a904e22192867abd27/apps/web/src/components/WalletAttempts.tsx#L271-L349) uses a single source tag. A failed migration stores `migration`. A subsequent one-off `readAttempts()` failure on focus replaces that tag with `read` at line 318. A later successful `pageshow` then clears the warning at lines 302–305 even if no migration succeeded. The asynchronous error path can replace the tag at line 311 too. The [diagnostic](https://github.com/djshellshoxxx/GhostPay/blob/e6f22ce84144212a0b1f53a904e22192867abd27/apps/web/src/lib/duplicateAttemptJournal.ts#L1116-L1157) only checks readability and consistency. [Migration](https://github.com/djshellshoxxx/GhostPay/blob/e6f22ce84144212a0b1f53a904e22192867abd27/apps/web/src/lib/duplicateAttemptJournal.ts#L658-L668) performs different work. The risk is a misleading recovery display. Admission guards and stored evidence are unchanged.

   Extend the [migration regression](https://github.com/djshellshoxxx/GhostPay/blob/e6f22ce84144212a0b1f53a904e22192867abd27/apps/web/src/components/WalletAttempts.journalBlocked.test.tsx#L156-L178) with a transient mirror read failure followed by a fully awaited clean diagnostic. Preserve the unresolved migration or reconciliation warning through transient reads. Retain the [successful mirror-repair behavior](https://github.com/djshellshoxxx/GhostPay/blob/e6f22ce84144212a0b1f53a904e22192867abd27/apps/web/src/components/WalletAttempts.dismissed.test.tsx#L125-L145). In the [read-failure fixture](https://github.com/djshellshoxxx/GhostPay/blob/e6f22ce84144212a0b1f53a904e22192867abd27/apps/web/src/components/WalletAttempts.journalBlocked.test.tsx#L114-L136), the spy binds all successful reads to local storage, including reads on session storage. Delegate to the original getter with the original receiver so evidence from the two stores remains distinct.

2. **The checkout can retain a stale privacy notice.** Starting with a connected payer who has given direct consent, make the saved privacy settings unreadable before pressing Prepare. [Route capture](https://github.com/djshellshoxxx/GhostPay/blob/e6f22ce84144212a0b1f53a904e22192867abd27/apps/web/src/views/Pay.tsx#L719-L740) refuses the operation and invalidates consent. [Preparation](https://github.com/djshellshoxxx/GhostPay/blob/e6f22ce84144212a0b1f53a904e22192867abd27/apps/web/src/views/Pay.tsx#L1469-L1477) retains the resulting message in the action error. The [hold](https://github.com/djshellshoxxx/GhostPay/blob/e6f22ce84144212a0b1f53a904e22192867abd27/apps/web/src/views/Pay.tsx#L2142-L2151) and [action error](https://github.com/djshellshoxxx/GhostPay/blob/e6f22ce84144212a0b1f53a904e22192867abd27/apps/web/src/views/Pay.tsx#L2413-L2425) can display the same message twice. The [hold transition](https://github.com/djshellshoxxx/GhostPay/blob/e6f22ce84144212a0b1f53a904e22192867abd27/apps/web/src/views/Pay.tsx#L1010-L1019) clears only `pay.direct.blocked`, leaving `scanPrivacy.blocked.settingsUnreadable` visible after valid settings return.

   Exercise this path with the existing [connected wallet helper](https://github.com/djshellshoxxx/GhostPay/blob/e6f22ce84144212a0b1f53a904e22192867abd27/apps/web/src/views/Pay.privacy.test.tsx#L292-L319). Require exactly one diagnostic while unreadable, then valid private settings, fresh consent and disappearance of the stale message. Preserve unrelated unknown-payment and approval warnings. No extra wallet request or RPC should occur while blocked.

## What the donor preserves

- The [new entry and stale-click tests](https://github.com/djshellshoxxx/GhostPay/blob/e6f22ce84144212a0b1f53a904e22192867abd27/apps/web/src/views/Pay.privacy.test.tsx#L355-L395) cover initial denial, missing direct buttons, no RPC, recovery after a valid save, and refusal of a queued click. The unchanged mid-dialog tests still assert no wallet submission. The current four catalogs all contain the existing English message.
- The [resume handler](https://github.com/djshellshoxxx/GhostPay/blob/e6f22ce84144212a0b1f53a904e22192867abd27/apps/web/src/components/WalletAttempts.tsx#L271-L338) checks revision after the asynchronous diagnosis and reconciliation. It limits clearing on resume to a complete diagnosis. It adds no wallet call or journal mutation.
- The source has one commit over the reviewed base. The diff contains two components, their two tests and an additive eleven-line claim. `git diff --check` passed. The recorded `GP-0102-AG-PAY-JOURNAL` claim names the full head as ready for review. The other new PRs through #1392 and the recorded GP-NIGHT work have no matching edits to these four files. The older #1133 and #1135 stacks overlap by path. Their Tor Browser and HD-6 decisions stay separate. This donor introduces neither the checkout status callback nor a change to reorganization handling.

## Verification limits

These are source-level paths for reproduction. The coordinator owns execution of the focused tests, hosted checks and final composition verification. No source or remote branch was edited by this reviewer. This review confers no human approval, audit or release authorization.
