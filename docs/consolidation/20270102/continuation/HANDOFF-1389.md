# Local test correction for draft #1389

The [web shard](https://github.com/djshellshoxxx/GhostPay/actions/runs/53296528549/job/165057747412) failed the web unit step on [5512e01a37ca1ad34715f95b2200a854ddb3f758](https://github.com/djshellshoxxx/GhostPay/commit/5512e01a37ca1ad34715f95b2200a854ddb3f758). Its annotation reports exit 1. [Web coverage](https://github.com/djshellshoxxx/GhostPay/actions/runs/53296528549/job/165072151542) was skipped. The [TypeScript aggregate](https://github.com/djshellshoxxx/GhostPay/actions/runs/53296528549/job/165081654241) reported that a required job failed. The log redirect was inaccessible. The local failure below is reproducible at that exact source. Additional hosted failures remain possible.

## Evidence for GP-0102-TOR-PAY-FOLLOWUPS

- The two affected web files passed 16 of 17 tests at the submitted head. During the retry delay, checkout freshness changed. The test expected the text of the raw error. Because the approval had already been sent, the app reported incomplete verification and preserved the submitted hash. Treating this as an ordinary pre-send failure would give the payer the wrong information.
- The [test-only patch](1389-tests.patch) requires rejection, the same cause object, the retained hash on both the error and outcome, one wallet send, one allowance read and one 1,500 ms delay. It also guards against showing the raw message. The in-flight case remains untested.
- The corrected files passed 17 of 17 tests. Targeted ESLint and the full web typecheck passed. The corresponding CLI suite passed 39 of 39 on the original. The [independent AI review](reviews/1389-assertion.md) records the exact patch and limits.
- Local verification branch `verification/0102b-1389` ended at `00807f28d60b4e60045de312bce87c23c5ac130c`. The shared patch excludes the local coordination claim. No change was pushed to the draft or to production code.

On the named source the author can verify applicability with `git apply --check 1389-tests.patch`. For a changed head, compare the test and runtime again. Re-run `npm exec -w apps/web -- vitest run src/lib/payExec.recheckApproval.test.ts src/views/Pay.approvalRecheck.test.tsx --coverage=false` and submit the owner's new head for full CI.

The shared patch uses two context lines so the patch itself has no final blank line. Its SHA-256 is `dd438d9e769a554259663a0e0287d061984accd27592d8577765374112960163`. I applied the patch to an isolated Git index at the submitted head. The resulting tree matches the independently reviewed local correction outside its verification claim. The review records the digest of the earlier three-line context form.
