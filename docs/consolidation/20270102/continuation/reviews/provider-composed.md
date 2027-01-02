# Provider regression tests · independent review

**Decision — Clear for hosted qualification.** I found no source or ownership blocker in the composition below. The integration coordinator must recheck the exact head, reviewed tree, ownership, current main, review threads and hosted gates before merging.

GP-0102B-REV-C3 · independent AI reviewer · `review/0102b-review-c` · January 2, 2027, 13:17 UTC

| Item | Git object |
|---|---|
| Main after [#1385](https://github.com/djshellshoxxx/GhostPay/pull/1385) | `713a47beb603a12bf8d5db144301fd0796528328` |
| Candidate on `integration/0102b-provider` | `a7e28e4dff51369e152e06883b35cbe5bb2aa3fe` |
| Reviewed tree | `066de4c51f049a62a747862cac75ebc53381018f` |
| Named source on `integration/session1-testnet-1228` | `64f7b6fda143246234bb47338fbf8179a6469b9a` |
| Historical test authoring commit | `e1497b2d348288eb87308e54f76f9617e3d7dc1f` |
| [Ownership registry](https://github.com/djshellshoxxx/GhostPay/blob/09a8e6c215f3fd76e364afcbaf2dcc075f9c1ba8/claims.json) | `09a8e6c215f3fd76e364afcbaf2dcc075f9c1ba8` |

## Source comparison

- The [95-line provider test](https://github.com/djshellshoxxx/GhostPay/blob/713a47beb603a12bf8d5db144301fd0796528328/scripts/sepolia-provider.test.mjs) moved to `scripts/testnet/sepolia-provider.test.mjs`. After correcting just the two relative imports, I verified exact byte equality. Its old blob is `a5ba5240108034fcc29da970e6f47f98b7732911` and new blob is `290d6965fa76655201c68c0a6b176994368829aa`. The existing [CI shard](https://github.com/djshellshoxxx/GhostPay/blob/713a47beb603a12bf8d5db144301fd0796528328/.github/workflows/ci.yml#L182-L185) and [local suite with cast](https://github.com/djshellshoxxx/GhostPay/blob/713a47beb603a12bf8d5db144301fd0796528328/scripts/dev/local-ci.sh#L58-L61) already select this directory. The fixture supplies synthetic responses through an in-memory transport.
- The AppShell test adds one import and two scenarios, yielding three executions. I compared candidate lines 79–87 and 445–459 with [the cross-tab case](https://github.com/djshellshoxxx/GhostPay/blob/64f7b6fda143246234bb47338fbf8179a6469b9a/apps/web/src/AppShell.settingsSync.test.tsx#L58-L66) and [the session-only case](https://github.com/djshellshoxxx/GhostPay/blob/64f7b6fda143246234bb47338fbf8179a6469b9a/apps/web/src/AppShell.settingsSync.test.tsx#L225-L239). The sole change within each is a stricter rejection match on `manifest.readback.secondRpc`. Removing the 27 added lines reproduced the complete existing main file byte for byte.
- Seven lines prepend the claim. The four commits above main touch only that log and these tests, counting the old and new paths for the moved file. The patch passes Git's whitespace check. No runtime, settings persistence, dependency, workflow, contract, payment activation or held implementation changed.

## Behavior checked

The mock primary opens once after a storage event switches it to the same secondary URL or an equivalent uppercase hostname with the default HTTPS port. A retained callback must produce an [unavailable readback](https://github.com/djshellshoxxx/GhostPay/blob/713a47beb603a12bf8d5db144301fd0796528328/apps/web/src/lib/manifest.ts#L83-L94). This assertion deliberately permits any refusal by the retained callback. The current callback separately must reject for the exact duplicate-provider reason. The recorded call list proves no second client was opened. This matches the [guard before cache lookup](https://github.com/djshellshoxxx/GhostPay/blob/713a47beb603a12bf8d5db144301fd0796528328/apps/web/src/AppShell.tsx#L573-L596).

The session-only case verifies a successful save, an empty [persisted secondary map](https://github.com/djshellshoxxx/GhostPay/blob/713a47beb603a12bf8d5db144301fd0796528328/apps/web/src/lib/settings.ts#L418-L425), no unconfirmed baseline, the same refusal reason and zero client opens. The fixture clears session-only state in a finally block. The tests establish duplicate endpoint refusal under these conditions. Distinct endpoints alone cannot establish independence of their operators.

## Ownership and verification limits

The registered GP-0102B-PROVIDER scope names exactly these tests and expressly excludes the separate #1252 assignment. I compared the test paths across all merge bases of the 57 open PRs in the coordinator's snapshot. Three older stacks intersected the web test.

- #1252 at `472cb18f7a8bd2661bd04c2c503f0f1f8bebb95a` is an ancestor of the historical source and carries the same test blob `9f3ad7b568d7c0890bc71c99f777c0223f10b56b`. GP-1228-S1 reserves conflict resolution on its own local copy. This test port touches neither that copy nor its settings implementation.
- #1284 carries the same AppShell test blob as current main. #906 lacks the two selected scenarios. No other open PR in that comparison changed these test paths.
- Neither historical stack nor #1139 enters the candidate's ancestry. The existing holds remain. The [scope recorded for #1385](https://github.com/djshellshoxxx/GhostPay/pull/1385) specifically identifies the provider donor.

I compared the coordinator's discovery logs by name. The 17 existing tests and 10 direct provider tests appear exactly once each in the 27-test result, all passing. A preliminary web run failed to resolve the payment URI package. Its later head-specific log reports 151 of 151 tests passing across eight files. I ran no tests myself, made no source edits, and issue no human approval or release clearance.
