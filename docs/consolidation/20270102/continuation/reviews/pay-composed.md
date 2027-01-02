# Checkout consent and journal recovery after integration

GP-0102B-REV-A · 2 January 2027 · independent AI review on `review/0102b-review-a`

**Disposition** · The two [original findings](pay.md) and storage fixture issue are resolved in this composition. I found no further blocker to submitting this tree for hosted qualification. Confirm the current main, source and claim pins before a serialized merge. Recheck any revised composition.

| Object | Verified commit |
|---|---|
| Reviewed candidate | [5330faf8ecdf263c479c605c5e27d9a8da61ad24](https://github.com/djshellshoxxx/GhostPay/commit/5330faf8ecdf263c479c605c5e27d9a8da61ad24) |
| Reviewed tree | `1c8184920265acd7591a51cdb712e60057c19177` |
| Main | [713a47beb603a12bf8d5db144301fd0796528328](https://github.com/djshellshoxxx/GhostPay/commit/713a47beb603a12bf8d5db144301fd0796528328) |
| [#1392](https://github.com/djshellshoxxx/GhostPay/pull/1392) | [e6f22ce84144212a0b1f53a904e22192867abd27](https://github.com/djshellshoxxx/GhostPay/commit/e6f22ce84144212a0b1f53a904e22192867abd27) |
| [Ownership registry](https://github.com/djshellshoxxx/GhostPay/blob/e2afd75e9ec32d5e918a2f7329bf2f298b76815b/claims.json) | `e2afd75e9ec32d5e918a2f7329bf2f298b76815b` |

## Journal

[WalletAttempts](https://github.com/djshellshoxxx/GhostPay/blob/5330faf8ecdf263c479c605c5e27d9a8da61ad24/apps/web/src/components/WalletAttempts.tsx#L248-L252) now keeps separate read and write errors. The write error takes precedence. A migration failure survives both a synchronous mirror read failure and a rejected asynchronous diagnostic. A failure while repairing the mirror follows the same rule. A complete focus or page-show diagnosis clears only the read error. Incomplete or obsolete diagnostics cannot clear it. Connection changes invalidate earlier asynchronous work through the [revision check and cleanup](https://github.com/djshellshoxxx/GhostPay/blob/5330faf8ecdf263c479c605c5e27d9a8da61ad24/apps/web/src/components/WalletAttempts.tsx#L273-L344).

The [new four-case test](https://github.com/djshellshoxxx/GhostPay/blob/5330faf8ecdf263c479c605c5e27d9a8da61ad24/apps/web/src/components/WalletAttempts.journalBlocked.test.tsx#L182-L217) exercises both write stages against each read failure, then a clean page show. The [storage fixture](https://github.com/djshellshoxxx/GhostPay/blob/5330faf8ecdf263c479c605c5e27d9a8da61ad24/apps/web/src/components/WalletAttempts.journalBlocked.test.tsx#L114-L138) now directs session reads to session storage. A separate [mirror retry test](https://github.com/djshellshoxxx/GhostPay/blob/5330faf8ecdf263c479c605c5e27d9a8da61ad24/apps/web/src/components/WalletAttempts.dismissed.test.tsx#L125-L145) covers the recovery path after a later write succeeds.

The existing [journal notification path](https://github.com/djshellshoxxx/GhostPay/blob/5330faf8ecdf263c479c605c5e27d9a8da61ad24/apps/web/src/components/WalletAttempts.tsx#L275-L284) still clears both messages after a successful synchronous read on a journal event. Cross-tab storage events can also trigger that path. This review establishes the new focus and page-show behavior only. The [diagnostic](https://github.com/djshellshoxxx/GhostPay/blob/5330faf8ecdf263c479c605c5e27d9a8da61ad24/apps/web/src/lib/duplicateAttemptJournal.ts#L1116-L1124) never authorizes payment. No admission or persistence code changed.

## Checkout

The [RPC guard](https://github.com/djshellshoxxx/GhostPay/blob/5330faf8ecdf263c479c605c5e27d9a8da61ad24/apps/web/src/views/Pay.tsx#L719-L740) invalidates consent on unreadable settings and refuses the request before acquiring a client. The [direct-connection control](https://github.com/djshellshoxxx/GhostPay/blob/5330faf8ecdf263c479c605c5e27d9a8da61ad24/apps/web/src/views/Pay.tsx#L1987-L2001) rejects a stale click and still binds authorization to an invoice and route. The [warning](https://github.com/djshellshoxxx/GhostPay/blob/5330faf8ecdf263c479c605c5e27d9a8da61ad24/apps/web/src/views/Pay.tsx#L2144-L2157) avoids repeating an existing action error. [Recovery](https://github.com/djshellshoxxx/GhostPay/blob/5330faf8ecdf263c479c605c5e27d9a8da61ad24/apps/web/src/views/Pay.tsx#L1010-L1025) clears only the same unreadable-settings error by object identity. A subsequent error, unknown-payment warning or pending approval therefore survives that update. A repaired private route still requires consent.

The [new connected-payer regression](https://github.com/djshellshoxxx/GhostPay/blob/5330faf8ecdf263c479c605c5e27d9a8da61ad24/apps/web/src/views/Pay.privacy.test.tsx#L372-L394) requires a single warning, no repeated RPC or wallet calls, no payment attempt and fresh consent after the saved private settings return. Adjacent tests cover a stale click, refused storage reads during disclosure and preserving a hash after dispatch.

## Evidence and boundaries

- The original source and base are ancestors of the reviewed head. The [integration merge](https://github.com/djshellshoxxx/GhostPay/commit/459ae77d7cef64090b520943bed75502f66f6264) differs from the donor only in the claim log. The net change from main is confined to the two components, their tests and 16 added claim lines, matching `GP-0102B-PAY` and `GP-0102-AG-PAY-JOURNAL`. The Git whitespace check passed.
- The coordinator's local logs show four failed mixed-error cases before correction. An initial checkout run could not load an unbuilt workspace. A subsequent isolated run reproduced the double notice and stale notice after repair. The focused logs then record 55 passing tests across three files and a wider run of 204 passing tests across 13 files. These results overlap. I reviewed the logs and pinned Git trees independently without repeating the test runs.
- The HD-6 callback, Tor Browser handoff, transaction-state handling, approval policy, dependencies and deployment configuration are unchanged. This review supplies no human approval, release clearance or hosted CI result.
