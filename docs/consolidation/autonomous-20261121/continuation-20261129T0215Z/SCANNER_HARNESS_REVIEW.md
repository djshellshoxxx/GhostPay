# Independent scanner control-flow harness review

Reviewer: independent scanner provenance reviewer (/root/scanner_review).
Final execution completed: 2026-11-29T02:17:00.822Z.
Runtime: Node v24.22.3.
Disposition: the final harness supports its explicitly limited control-flow claims. No further harness correction is necessary for those claims. This is not cryptographic qualification, a native repository test pass, formal PR approval or ownership clearance.

## Source integrity and execution

I independently read all three harness files supplied by root: core-crypto-double.mjs, case-suite.mjs and run.mjs. The runner asserts exact Git-blob identity for the unmodified main scanner source (3d22991c284bc58ef0abe27671785ef768546259 at main 0934ea094cb1db90293b74d2d1e9d9324e09a883) and donor source (3ad466bae0d7d19187260e0696c0d29fb6a71293 at #270 head 73545f63112910d46002718354ab5e99f8652e1f). It installs only the explicitly named local test double in each scratch workspace.

I copied the three harness files and the two source inputs byte-for-byte into harness-review-final/, recorded SHA-256 and Git-blob hashes in input-manifest.json, and reran the unchanged copy:

```sh
node /workspace/scratch/780bf72daae5/ghostpay-consolidation-20261129/agents/scanner_review/harness-review-final/scanner-flow/run.mjs
```

The comparator exited 0. The baseline child intentionally exited 1 with precisely the two missing call-avoidance assertions; the donor child exited 0. Each child has the original harness's 15-second timeout. Both executions completed within that bound. This completion time is not a scanner performance measurement.

Post-run hashing confirmed all original harness/source inputs and my final input copies remained unchanged. The rerun wrote only under my evidence directory and did not overwrite root's results or touch repository source, branches, PRs, checks, corpus or coordination lease.

An earlier independently rerun version is preserved separately in harness-review/. Root then revised only the first fixture's supported-log placement to match the original donor at index 128; I reviewed that exact diff and reran the final version. The final results are the ones used below.

## Independently observed final results

| Case | Main | Donor | Evidence |
| --- | --- | --- | --- |
| Unsupported schemes, valid result and replay | Failed call-count expectation only | Passed | Main made 258 checker calls; donor made 1. Both preserved one matching result, one replay result, counts 258→259 and progress [128,256]. |
| Cancellation after unsupported-scheme progress | Failed call-count expectation only | Passed | Main made 128 checker calls; donor made 0. Both stopped at 128 scanned, returned no match, and invoked the simulated wipe boundary. |
| Omitted runtime scheme | Passed | Passed | Two non-memoized calls and two corresponding matches. |
| Strict versus deep-scan memo isolation | Passed | Passed | Two checker calls, only two deep-scan matches, both tagMatches false. |
| Replay-memo full clearing | Passed | Passed | Existing limit 4096 retained; 4097 distinct synthetic keys plus one post-clear replay produced 4098 calls. |
| Malformed metadata | Passed | Passed | Two calls, no memoized match, two scanned. |
| Constructor/cancel/dispose wipe-call boundary | Passed | Passed | Invalid key path, input-copy wipe, simulated held-secret wipe, stopped scan and disposed-session rejection followed existing control flow. |
| Protocol transitions | Passed | Passed | NOT_STARTED, ready, matches, BAD_KEYS, NOT_STARTED and ended sequence retained; replacement called the simulated prior-secret wipe. |

Totals: main 6 passed / 2 expected failed / 0 skipped; donor 8 passed / 0 failed / 0 skipped. The two captured baseline errors are exactly “258 !== 1” and “128 !== 0”, rather than unrelated failures merely occurring in the same named cases.

Raw outputs are preserved in harness-review-final/scanner-flow/{main-results.json,donor-results.json,comparison.json,main-stdout.log,main-stderr.log,donor-stdout.log,donor-stderr.log}. Input/source immutability is recorded in harness-review-final/post-run-verification.json.

## Limits that must travel with these results

- The local core-crypto replacement deliberately does no curve validation, ECDH, hashing, address derivation or genuine secret-container handling. It recognizes synthetic fixture shapes and mutates synthetic Uint8Arrays. These checks demonstrate that the scanner calls the replacement methods at the expected boundaries; they cannot establish real cryptographic correctness, native key disposal guarantees or disclosure resistance.
- The runtime source is exact, but these eight cases are a supplemental Node harness, not execution of the donor's original Vitest tests or the repository's test configuration. The omitted-scheme case additionally repeats the log to verify existing non-memoization; that second call is a supplemental extension.
- The first final fixture follows the original donor's index-128 supported-log placement. Fixture keys/points and match calculation remain deliberately synthetic.
- No original million-log corpus, real crypto tests, coverage, lint, TypeScript compilation, production build, browser test or hosted CI was run by this independent harness review.
- Source review establishes that unsupported schemes were already rejected before ECDH; the donor avoids repeated spending-point validation. The observed checker-call difference is not a measured crypto speedup or new vulnerability.
- The source-provenance report's ownership conclusion remains unchanged: #270 owns the exact two paths, #784 claims the scan engine, and the coordination requests have no observed clearance reply.

The limited synthetic result is appropriate supplemental evidence for the held donor's disposition. It does not authorize importing the historical stack, changing #784, claiming repository acceptance, or proceeding past the owner/lease/review/check gates.

## Portable packaging and extraction-patch review — 2026-11-29T02:20:18Z

Independently compared publication/scanner-control/ with the exact final harness reviewed above. case-suite.mjs and core-crypto-double.mjs are byte-identical. run.mjs differs only by its two input paths, now inputs/main-scanner.txt and inputs/donor-scanner.txt; replacing those two strings in the reviewed runner reproduces the packaged runner byte-for-byte. Both packaged input files exactly match the reviewed runtime blobs 3d22991c284bc58ef0abe27671785ef768546259 and 3ad466bae0d7d19187260e0696c0d29fb6a71293. No test or execution behavior was otherwise changed, so another runtime rerun was unnecessary for this packaging-only review.

Generated a fresh two-file unified diff directly from the independently fetched main and #270 files and compared it to owner-held-extraction.patch: exact byte equality. The patch is 5 additions/1 deletion in scannerCore.ts and 58 additions/0 deletions in scannerCore.test.ts, with no other paths. The corresponding #784 snapshots remain byte-identical to main for both files. Patch SHA-256: 4035d91329eab989beb33927e03b29bd397e480da6cc5a9edea744bf0be7b660. Evidence is saved in packaging-verification.json.

No packaging correction is needed. This verifies preservation of the original donor delta and portable evidence, not permission to apply it. The patch was not applied by this reviewer; ownership, current native qualification and merge gates remain unchanged.

