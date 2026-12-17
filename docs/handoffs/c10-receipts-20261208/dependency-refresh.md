# C10 dependency, ownership and hosted-check refresh

Observed at 2026-12-08 17:27 Pacific (2026-12-09 01:27 UTC). Read-only GitHub inspection by the independent `dependency_refresh` worker. No branch, claim, PR, lease or application changes were made by this inspection.

## Source and integration authority

- Current main: `ed1f19d13cb45c31cc42dff7f79a1c326bfa1cb3`.
- [C10 PR #898](https://github.com/djshellshoxxx/GhostPay/pull/898): open, draft, head `a8189721170458d380d23c9b78b9904d1d574c90`; GitHub reports mergeable against that main. This reports mechanical mergeability only, not authorization or qualification.
- [Integration lock](https://github.com/djshellshoxxx/GhostPay/blob/automation/ghostpay-integration-lock/integration-lock.json): status `held`, generation 81, owner `codex-ghostpay-f483cf413900`. Its recorded expiry is 2026-12-04 08:40:54 UTC. Expiry does not transfer integration authority.
- The most recent external [#380 coordinator handoff](https://github.com/djshellshoxxx/GhostPay/pull/380#issuecomment-7505687798) still records the externally held lease. The subsequent [C10 claim](https://github.com/djshellshoxxx/GhostPay/pull/380#issuecomment-7536426633) preserves it. The recent-comments query returned 84 entries, below the 100-entry page size, with that C10 claim last. No later release or transfer was observed.

## Current dependency heads

| PR | State at observation | Exact head | C10 disposition |
| --- | --- | --- | --- |
| [#796](https://github.com/djshellshoxxx/GhostPay/pull/796) | Open, draft, unmerged | `ce2b3418fb620ff5632adc1391d08073c06af7c0` | Mandatory fee and caller dependency remains unresolved. |
| [#873](https://github.com/djshellshoxxx/GhostPay/pull/873) | Open, ready, unmerged | `080d22b35e15aa3593f420cbdf7b698b538533dc` | Mandatory durable archive/recovery dependency remains unresolved. PR body still calls itself draft; state here uses current API metadata. |
| [#885](https://github.com/djshellshoxxx/GhostPay/pull/885) | Open, ready, unmerged | `950112c0c7910e7acc1b1ad1a1e05d53e7b5c2a9` | Wallet authorization composition remains separate. |
| [#886](https://github.com/djshellshoxxx/GhostPay/pull/886) | Open, draft, unmerged | `765eb16a18efdba9102bf5f8f454a74eea1d9259` | Owns web receipt, timing, Pay/session/scanner and related receiving source. |
| [#894](https://github.com/djshellshoxxx/GhostPay/pull/894) | Open, draft, unmerged | `706b9dafa3d54df4af098b21e0151a7468cb13e7` | Miscellaneous web hardening scope preserved. |
| [#831](https://github.com/djshellshoxxx/GhostPay/pull/831) | Open, draft, unmerged | `6065978a7b15667f6dab6314b2880123df9efb21` | P12 selective disclosure remains a dormant, distinct feature. |
| [#861](https://github.com/djshellshoxxx/GhostPay/pull/861) | Closed, merged into #831 branch | `20497ae429b2017a94c82a03f114d504f40aa8a9` | Merge `7e1a0a895c10d38f7db6f5d81dc74b42d49659c9`; not a main merge or ordinary-receipt completion. |
| [#884](https://github.com/djshellshoxxx/GhostPay/pull/884) | Closed, merged into #831 branch | `ddd5e36f2a168d353cde74822fe7e394f6e48c72` | Merge `466dc3e801ecd130484f035b088acd88785666eb`; same separation applies. |
| [#587](https://github.com/djshellshoxxx/GhostPay/pull/587) | Open, draft, unmerged; stacked on timestamp retention branch | `19a11f90db0bcf84c94a0b883a310e103ce8878a` | Owns `docs/user/reconciliation-and-receipts.md`; correction handoff retained. |

## Changed-file comparison

Fetched complete changed-filename inventories for all nine rows above and #898, then compared exact paths. Every intersection with #898 is only the additive shared registry `docs/ai/ACTIVE_WORK.md`. None touches either C10 production change:

- `packages/invoice-schema/src/receipts.ts`
- `packages/ux-receipts/src/verify.ts`

None owns the new C10 test paths or the pending `apps/web/e2e/receipt-c10.spec.ts` and `apps/web/playwright.c10.config.ts`. #873 still owns its archive harness, archive E2E, archive component test, web reconciliation tests and portable vault implementation. #885 owns its authorization files and Pay consumer source/tests. #886 owns shared web receipt and receiving source. C10 has not edited those files. This is a bounded comparison against the explicitly requested current inventories, not a claim that no other repository work exists.

## Hosted checks at candidate head

At `a8189721170458d380d23c9b78b9904d1d574c90`, 15 check runs were returned:

- 9 queued.
- 4 in progress.
- 1 skipped: Pages release gates.
- 1 neutral: Mergify merge queue.
- 0 success or failure conclusions at this observation.

Six workflow runs were present. [CI](https://github.com/djshellshoxxx/GhostPay/actions/runs/48204380206), [CLI operator qualification](https://github.com/djshellshoxxx/GhostPay/actions/runs/48204380142), [Hosting kit](https://github.com/djshellshoxxx/GhostPay/actions/runs/48204380154) and [CodeQL/PR #898](https://github.com/djshellshoxxx/GhostPay/actions/runs/48204374719) were queued. [Pages](https://github.com/djshellshoxxx/GhostPay/actions/runs/48204380146) and [Beta acceptance](https://github.com/djshellshoxxx/GhostPay/actions/runs/48204380255) were in progress.

Required hosted CI is therefore pending, not passed. Subsequent commits need their own exact-head check refresh.

## Next executable action

Finish local refreshed-source qualification and publish its evidence. The existing coordinator must compose mandatory dependencies, retain the separate P12 scope, obtain required reviews and exact-head CI, and resolve the held integration authority before a main merge. This inspection does not authorize taking over any owner or waiving any gate.


## Exact #873 snapshot-admission follow-up

A second read-only inspection checked `packages/ux-vault/src/reconciliation-portable.ts` at exact PR head `080d22b35e15aa3593f420cbdf7b698b538533dc`. It does not repair independent finding C10-R2. `archiveReceipt` verifies its original argument, then spreads that argument into `validateArchivedReceipt`. That validator checks payload shape, signature encoding, scope and timestamp, but does not cryptographically verify the final detached combination. The owner must validate and store the same verified snapshot.

The PR's new `assertImportedReceipts` does verify backup-import entries; this is a different admission boundary and should not be duplicated. Export rechecks signatures via `receiptJson`, and archived receipts remain explicitly excluded from payment evidence. Actual ReceiptPanel input is frozen signed output. This follow-up is source inspection only; no normal UI exploit, settlement bypass or runtime reproduction is claimed.

Exact source: https://github.com/djshellshoxxx/GhostPay/blob/080d22b35e15aa3593f420cbdf7b698b538533dc/packages/ux-vault/src/reconciliation-portable.ts
