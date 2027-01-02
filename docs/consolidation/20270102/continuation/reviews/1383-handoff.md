# Portability draft #1383

GP-0102B-REV-C2 · 2 January 2027, 13:10 UTC · read-only AI source review · isolated branch `review/0102b-review-c`

**Leave this draft with its originating worker.** [#1383](https://github.com/djshellshoxxx/GhostPay/pull/1383) and its [branch claim](https://github.com/djshellshoxxx/GhostPay/blob/b958ce817ac52257ce666b1e34407909476e8c06/docs/ai/ACTIVE_WORK.md#L9314-L9323) both restrict GP-0102-PORTABLE-NET-TRANSPORT-HEX to draft work. The [registry](https://github.com/djshellshoxxx/GhostPay/blob/e7998a4c05efc8e895098dbe11da06d5ac16e1bc/claims.json) has no separate transfer for this branch. The GP-PORTABLE-0102 entry belongs to the engineering CLI in #1387.

| Reference | Pinned value |
|---|---|
| Source | `claude/portable-modules-817v4w` · [b958ce817ac52257ce666b1e34407909476e8c06](https://github.com/djshellshoxxx/GhostPay/commit/b958ce817ac52257ce666b1e34407909476e8c06) |
| Source tree | `0f2362747e7fabb28a93831db65b1a6cac0150a4` |
| Source parent and recorded PR base | [8adaf129f9abd1f226d92150bf1d29f470bdf096](https://github.com/djshellshoxxx/GhostPay/commit/8adaf129f9abd1f226d92150bf1d29f470bdf096) |
| Current comparison | [713a47beb603a12bf8d5db144301fd0796528328](https://github.com/djshellshoxxx/GhostPay/commit/713a47beb603a12bf8d5db144301fd0796528328) |

## Implementation and evidence

The [only runtime edit](https://github.com/djshellshoxxx/GhostPay/blob/b958ce817ac52257ce666b1e34407909476e8c06/packages/net-transport/src/credentials.ts#L50-L58) replaces a private byte-to-hex loop with `bytesToHex` from `@noble/hashes/utils.js`. For ordinary typed byte arrays the helper produces two lowercase hexadecimal characters per byte without a prefix. Input validation, byte counts, purpose labeling, caching and rotation branches remain unchanged. [Existing tests](https://github.com/djshellshoxxx/GhostPay/blob/b958ce817ac52257ce666b1e34407909476e8c06/packages/net-transport/src/core.test.ts#L75-L123) cover session and request behavior, a fixed synthetic input, call count and invalid return types. The fixed test byte does not exercise a leading zero. The owner could add a small zero-padding assertion at the next revision.

The [manifest](https://github.com/djshellshoxxx/GhostPay/blob/b958ce817ac52257ce666b1e34407909476e8c06/packages/net-transport/package.json#L45-L48) and lockfile already select `@noble/hashes` 2.4.0. Its installed package declares the explicit ESM subpath permitted by [ADR-0004](https://github.com/djshellshoxxx/GhostPay/blob/b958ce817ac52257ce666b1e34407909476e8c06/docs/adr/ADR-LOG.md#L14-L15). The draft adds a runtime import to the Node-side module. The [browser entry](https://github.com/djshellshoxxx/GhostPay/blob/b958ce817ac52257ce666b1e34407909476e8c06/packages/net-transport/src/browser.ts) does not export this module, and the relevant profile reference is type-only. No dependency version, public export, manifest, lockfile, workflow or contract changes. No speed improvement was measured here.

## Reconciliation for the owner

- Main advanced through #1385. Of the four donor paths, only the claim log changed on main. The donor adds 11 claim lines at the end and main adds six at the top. A Git three-way comparison showed no conflict markers.
- Compared the four paths with all 56 other open PRs across their merge bases. All nine later open PRs through #1393 share only the claim log. None of the 56 changes the runtime file or the portability log. Five earlier PRs also touch the handoff file, namely #906, #1105, #1133, #1152 and #1156. Preserve their separate holds.
- If combined with [#1384 at 853f2323](https://github.com/djshellshoxxx/GhostPay/blob/853f2323408c985ddb58ecc14c8a556ef2ddf2f3/.ai/negative-knowledge.jsonl#L3), update NK-003's source citation. The [qualification note](https://github.com/djshellshoxxx/GhostPay/blob/b958ce817ac52257ce666b1e34407909476e8c06/docs/ai/HANDOFF.md#L64) moves from line 55 to 64. The separate pinned script remains unchanged.
- `git diff --check` from the common base exited 2 for one extra blank line at the end of [PORTABILITY_LOG.md](https://github.com/djshellshoxxx/GhostPay/blob/b958ce817ac52257ce666b1e34407909476e8c06/docs/ai/PORTABILITY_LOG.md#L15). Remove it before requesting fresh review.
- The [draft checks](https://github.com/djshellshoxxx/GhostPay/pull/1383/checks) included 38 successful check runs and one successful status, three release or deployment skips and a neutral Mergify result. No review threads or formal approval were present. The donor reports a missing CLI build in both local baselines and six passes after building the CLI. On handoff, confirm scope, retest the updated composition with prerequisites built, obtain independent review and check the new CI results under the coordinator’s lock.

I used static source, scoped claims, Git history and GitHub metadata only. I ran no draft code, tests, network probes or credential operations. No source branch or remote record changed.
