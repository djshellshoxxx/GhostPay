# Scanner donor provenance and ownership review

Checked at: 2026-11-29 02:12:36 UTC

Scope: read-only comparison of the unsupported-scheme scanner optimization in #270, #275, #365, #367 and #372 against main and #784. Instructions were read from current-main AGENTS.md, STOP_WORK_20261125.md and WORKFLOW.md before source review. No repository source, PR, branch, lease or workflow was changed. No runtime tests were executed by this review; source-file hashing and diffing were performed locally with Python standard-library code.

## Decision

The optimization remains a distinct, recoverable shared-core change absent from both main and #784. It is not established as unclaimed: #270 explicitly owns the two source paths, #784 claims the scan engine, and the November 28 coordination request has no ownership-clearance response. Preserve that coordination hold. A separate current-main extraction can be considered after the relevant owners resolve overlap; do not merge or cherry-pick any whole historical composition.

This is an ordinary work-avoidance improvement, not a demonstrated security vulnerability. The current crypto API already rejects unsupported schemes before the shared-secret/ECDH calculation. Its spending-public-key validation occurs first; the donor avoids repeating that validated-key work for logs that cannot match.

## Exact source pins

| Ref | Current source head | Scanner runtime blob | Scanner test blob |
| --- | --- | --- | --- |
| main | 0934ea094cb1db90293b74d2d1e9d9324e09a883 | 3d22991c284bc58ef0abe27671785ef768546259 | 902cb6d07492fc8b08131d17b94d7d3fbc70c826 |
| #270 | 73545f63112910d46002718354ab5e99f8652e1f | 3ad466bae0d7d19187260e0696c0d29fb6a71293 | 64d9d0d95a66da023f2968faa7bd97c7dbe66605 |
| #275 | dc821780e05483d1b35062a74b07be7ed9ca2f1c | 3ad466bae0d7d19187260e0696c0d29fb6a71293 | 64d9d0d95a66da023f2968faa7bd97c7dbe66605 |
| #365 | 45ece45defd2a26cfb7f471ea4654ba4d1d2266e | 3ad466bae0d7d19187260e0696c0d29fb6a71293 | 64d9d0d95a66da023f2968faa7bd97c7dbe66605 |
| #367 | 50ccf5c8b396247b524e5115ebe51575ca79d318 | 3ad466bae0d7d19187260e0696c0d29fb6a71293 | 64d9d0d95a66da023f2968faa7bd97c7dbe66605 |
| #372 | 055d33e042c63edf1d5bbbdd7833d3c1ef93733d | 3ad466bae0d7d19187260e0696c0d29fb6a71293 | 64d9d0d95a66da023f2968faa7bd97c7dbe66605 |
| #784 | 3f3e69cb0d21033e149d4a0f56852ca874929408 | 3d22991c284bc58ef0abe27671785ef768546259 | 902cb6d07492fc8b08131d17b94d7d3fbc70c826 |

The runtime path is `apps/web/src/lib/scannerCore.ts`; the test path is `apps/web/src/lib/scannerCore.test.ts`. All 14 fetched copies were independently rehashed as Git blobs and matched the API-reported identifiers. See source-manifest.json and blob-verification.json.

GitHub path history at the #270 head identifies original introducing commit [2557186cd7547990cc32978639e18162d4a69235](https://github.com/djshellshoxxx/GhostPay/commit/2557186cd7547990cc32978639e18162d4a69235) for both paths. This commit also contains JSON/merchant work and is not suitable for a wholesale cherry-pick under the narrowed beta scope. #275 merely inherits these scanner files while adding a separate policy-fixture repair. #365/#367/#372 carry byte-identical copies, not independent scanner implementations.

## Current behavior and exact delta

[Current scanner source](https://github.com/djshellshoxxx/GhostPay/blob/0934ea094cb1db90293b74d2d1e9d9324e09a883/apps/web/src/lib/scannerCore.ts):

- Lines 62–65: memoKey returns undefined for any scheme other than explicit 1n, so unsupported schemes and omitted runtime schemes do not use the replay memo.
- Lines 75–81: construction validates/copies the spending point and viewing scalar and zeroizes the caller-supplied viewing-key bytes in finally.
- Lines 95–117: processBatch checks cancellation, obtains a memo key, calls checkAnnouncement on a memo miss, then uses common count/match/progress handling.
- Lines 84–88 and 120–124: cancellation/disposal clears the memo and zeroizes session secret material.

[Current crypto source](https://github.com/djshellshoxxx/GhostPay/blob/0934ea094cb1db90293b74d2d1e9d9324e09a883/packages/core-crypto/src/stealth.ts), blob 6a5c51b87d0d9e8044442884c45476b0eef97d60:

- Lines 34–42: PublicAnnouncement permits omitted schemeId.
- Lines 64–71: parseAnnouncement rejects any present schemeId other than 1n before address, ephemeral-key or metadata parsing.
- Lines 157–176: checkAnnouncement first calls parseCompressedPoint on the spending public key at line 163, then parses the announcement; only after successful parsing does it calculate the shared hash at line 173.
- [Point parser](https://github.com/djshellshoxxx/GhostPay/blob/0934ea094cb1db90293b74d2d1e9d9324e09a883/packages/core-crypto/src/secret.ts), blob 214a10bf4453e453ed3101b10f362b9eef52dcaf, lines 148–155, decodes the compressed point with secp256k1.Point.fromBytes and returns a copy.

[Donor scanner source](https://github.com/djshellshoxxx/GhostPay/blob/73545f63112910d46002718354ab5e99f8652e1f/apps/web/src/lib/scannerCore.ts), lines 103–109, replaces just the initial hit assignment with the same unsupported-scheme predicate used by core crypto:

```ts
let hit: AnnouncementCheck | undefined = log.schemeId !== undefined && log.schemeId !== 1n
  ? { matches: false }
  : key === undefined ? undefined : this.memo.get(key);
```

The donor leaves key construction, valid/missing-scheme processing, memo insertion/clearing, scan count, progress cadence, cancellation and disposal unchanged. A full-file diff against current main confirms this is the only runtime delta. No optional indexer, device sync, multi-chain routing, storefront or merchant feature is involved in these two files.

## Three missing test cases

The [donor test source](https://github.com/djshellshoxxx/GhostPay/blob/73545f63112910d46002718354ab5e99f8652e1f/apps/web/src/lib/scannerCore.test.ts) differs from main only by the following 58-line insertion. It uses the real crypto implementation behind a pass-through spy; no synthetic crypto replacement is present in those original tests.

| Donor lines | Case | Assertion |
| --- | --- | --- |
| 40–66 | Unsupported schemes with progress, a valid match and replay | 257 synthetic logs using schemes 0n/2n/3n plus one valid payment produce one matching result, count 258 and progress [128,256]; one crypto check; subsequent valid replay increments count to 259 without another check. |
| 67–81 | Cancellation from progress callback after unsupported schemes | After 128 unsupported 2n logs the callback cancels before the appended valid payment; no matches, count 128, zero crypto checks. |
| 82–97 | Omitted runtime scheme compatibility | A synthetic valid payment with schemeId undefined still matches, count 1, and one crypto check. |

Source inference: current main would still satisfy matching/accounting behavior but call checkAnnouncement 258 times in the first case and 128 times in the second; the third is a compatibility control. This is supported by the historical [execution evidence](https://github.com/djshellshoxxx/GhostPay/blob/73545f63112910d46002718354ab5e99f8652e1f/docs/consolidation/followthrough-20261119/EXECUTION_EVIDENCE.md), line 74, which records the same runtime/test blob pairing: two failures/one control pass on the original runtime and 21/21 full-file cases on donor fefcd57fb2397685a361dcbb9b9cf705efbfc17b. These are historical results, not reruns on current dependencies/main.

## Ownership and coordination

1. #270's [ACTIVE_WORK entry](https://github.com/djshellshoxxx/GhostPay/blob/73545f63112910d46002718354ab5e99f8652e1f/docs/ai/ACTIVE_WORK.md), lines 1–21, assigns scannerCore{,.test}.ts to the ChatGPT follow-through coordinator. Its current PR is still open/draft, at the unchanged source head above. No release of these paths was found.
2. #367's [entry](https://github.com/djshellshoxxx/GhostPay/blob/50ccf5c8b396247b524e5115ebe51575ca79d318/docs/ai/ACTIVE_WORK.md), lines 1–10, owns its isolated composition/evidence and preserves original donor paths/claims. #372's [entry](https://github.com/djshellshoxxx/GhostPay/blob/055d33e042c63edf1d5bbbdd7833d3c1ef93733d/docs/ai/ACTIVE_WORK.md), lines 3–12, preserves #367 and the other recovery stack. Their continued presence does not authorize taking source ownership.
3. #784's [current ACTIVE_WORK entry](https://github.com/djshellshoxxx/GhostPay/blob/3f3e69cb0d21033e149d4a0f56852ca874929408/docs/ai/ACTIVE_WORK.md), lines 3–5, assigns Codex the Scan view, scan engine, RPC guards, durable scan storage and core recovery tests. Its scanner files remain main-identical, but its ownership scope overlaps.
4. Main's local ACTIVE_WORK-main.md was searched for scannerCore, unsupported-scheme work and the relevant branch names. Its current W7/W2 claims explicitly touch neighboring scanClient/Scan/scanPrivacy paths, and an older claim includes scannerCore.spam.nocov.test.ts. The absence of a literal current-main scannerCore runtime claim does not erase unmerged branch claims.
5. The scanner coordination comments [#270:7244995536](https://github.com/djshellshoxxx/GhostPay/pull/270#issuecomment-7244995536) and [#784:7244995217](https://github.com/djshellshoxxx/GhostPay/pull/784#issuecomment-7244995217) explicitly request owner coordination before extraction. They do not claim or approve the work.
6. Fresh REST issue-comment endpoints returned exactly two comments for each PR, matching the discussion wrapper. #270 has no later comment. #784 has only [7245405784](https://github.com/djshellshoxxx/GhostPay/pull/784#issuecomment-7245405784), a qualification-failure triage handoff, which does not respond to or clear the scanner extraction. Both PRs' REST review-submission and inline-comment lists are empty. Thus no observed coordination clearance or formal approval exists. #365/#367 comments are empty; #372's latest comment is unrelated clipboard ownership handoff.

These observations establish an ownership blocker, not permanent rejection of the donor. A future owner response or a newer central claim may resolve it; refresh before publication. No stale lease or age-based ownership takeover is authorized.

## Bounded local verification proposal

A control-flow-only harness may evaluate the exact preserved main and donor files under an explicitly labeled crypto test double, without altering either file or any branch. Such results can verify branch choice, call counts, accounting, callback cancellation and replay bookkeeping; they cannot establish genuine point validation, curve arithmetic, key safety, browser behavior, performance, native Vitest success or merge readiness. Root has proposed this bounded supplemental check; it is not included as completed in this report.

For a fully qualified, owner-cleared extraction:

1. Use a fresh isolated current-main checkout with the repository's locked dependencies and original library build commands. Preserve both old refs and all source hashes. Apply only the scanner runtime hunk and three original test cases; no mixed commit import.
2. Run the three original cases first against current main with its real pass-through crypto spy; record exact runtime/test/dependency hashes. Then run the whole original scannerCore.test.ts after applying the donor runtime hunk, including replay, cancellation, disposal, worker protocol and no-network regressions.
3. Run the existing current-main scanner integration/no-coverage corpus using the repository's config, with generated local logs and mock RPC only. Its current blob is 671e4041953379c58270388eebb201fcec2dd541. Do not replace it with historical #270 corpus blob 77ce0bd28772235418d9e241b0da84028068035f. Preserve its 180,000 ms deadline, corpus size and assertions. Historical 65.62-second success is not a current timing result.
4. Use current package scripts for affected TypeScript, typed lint, production build/bundle scanning and scanner-related browser gates. Obtain independent actual-tree review and exact-head hosted results before normal integration under the separately managed lease. A source optimization or synthetic harness pass does not discharge #784's existing qualification failures.

Suggested original focused invocations after checkout/setup and ownership clearance (not executed here):

```sh
npm exec --workspace @ghostpay/web -- vitest run src/lib/scannerCore.test.ts
npm exec --workspace @ghostpay/web -- vitest run --config vitest.nocov.config.ts src/lib/scannerCore.spam.nocov.test.ts
```

The normal web test script retains both coverage and no-coverage passes; these focused invocations are diagnostic subsets, not replacements for repository gates.

## Evidence and limitations

Saved evidence includes six PR metadata snapshots; complete retrieved discussion snapshots; REST issue/review/inline comment responses for #270/#784; path history; fourteen exact source copies and Git-blob verification; main crypto/config/corpus source; historical donor handoff/evidence; and ranged ownership entries. Main's supplied instruction/registry files were read in the parent reference directory and left unchanged.

One attempted path, apps/web/vitest.config.ts, returned an error because the current config is vite.config.ts. The actual vite.config.ts and vitest.nocov.config.ts were fetched and reviewed. No runtime, deployment, fund movement, package installation, source mutation, external post, PR/branch edit or merge was performed during this source-only review phase.

## Subsequent supplemental verification — 2026-11-29T02:17:00Z

At root's subsequent request, the reviewer independently inspected and reran an exact-byte copy of root's final, explicitly synthetic Node control-flow harness. Main produced 6 passes and 2 expected checker-call failures; donor produced 8 passes. No real cryptographic or native repository qualification is implied. See HARNESS_REVIEW.md and harness-review-final/scanner-flow/comparison.json for exact execution, unchanged-input verification and limits. This supplements the source-only phase recorded above without changing the ownership hold.

