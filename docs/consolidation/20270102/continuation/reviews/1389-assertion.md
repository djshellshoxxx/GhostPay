# Approval recheck test review for [#1389](https://github.com/djshellshoxxx/GhostPay/pull/1389)

GP-0102B-REV-A2 · 2 January 2027 · independent AI source review · `review/0102b-review-a`

**Disposition** · The revised test preserves rejection, cause identity and the submitted-approval outcome. No source concern remains with the test patch. The draft, hosted qualification and integration stay with its owner.

| Object | Pin |
|---|---|
| Draft source | [5512e01a37ca1ad34715f95b2200a854ddb3f758](https://github.com/djshellshoxxx/GhostPay/commit/5512e01a37ca1ad34715f95b2200a854ddb3f758) |
| Reviewed local commit | `00807f28d60b4e60045de312bce87c23c5ac130c` |
| Reviewed local tree | `c1d5da2c4c61aa480ea1d871f11aad332109dd45` |
| Reviewed patch SHA-256 | `a081813663d9d226247c1d7ba490bc1c8d0967fd22c77746353a6266cb60195e` |

I compared the patch with the Git test diff. The only formatting difference is a trimmed space on the final blank context line. Applying its hunk in memory to the pinned draft reproduced the reviewed test file byte for byte. Git whitespace and reverse-application checks passed. It changes one case in `apps/web/src/lib/payExec.recheckApproval.test.ts`. The only other difference in the local worktree history is an additive four-line coordination claim, excluded from the patch. The production functions and the other seven tests in this file are unchanged.

## Expected outcome

The [fixture](https://github.com/djshellshoxxx/GhostPay/blob/5512e01a37ca1ad34715f95b2200a854ddb3f758/apps/web/src/lib/payExec.recheckApproval.test.ts#L52-L64) already recorded a single approval and a transaction hash. The [draft test](https://github.com/djshellshoxxx/GhostPay/blob/5512e01a37ca1ad34715f95b2200a854ddb3f758/apps/web/src/lib/payExec.recheckApproval.test.ts#L129-L141) makes that approval visible with a success receipt, supplies an insufficient allowance and invalidates checkout during the first retry delay. At the next attempt the [retry guard](https://github.com/djshellshoxxx/GhostPay/blob/5512e01a37ca1ad34715f95b2200a854ddb3f758/apps/web/src/lib/payExec.ts#L483-L507) raises the internal error. The [caller](https://github.com/djshellshoxxx/GhostPay/blob/5512e01a37ca1ad34715f95b2200a854ddb3f758/apps/web/src/lib/payExec.ts#L610-L624) wraps it as a [PostBroadcastError](https://github.com/djshellshoxxx/GhostPay/blob/5512e01a37ca1ad34715f95b2200a854ddb3f758/apps/web/src/lib/payExec.ts#L63-L88) with the original hash and phase `verification-incomplete`. The [public diagnostic](https://github.com/djshellshoxxx/GhostPay/blob/5512e01a37ca1ad34715f95b2200a854ddb3f758/apps/web/src/lib/payExec.ts#L109-L127) asks the payer to verify the existing transaction and avoid a repeat. Requiring the private cause in that public message contradicts this behavior.

## Assertion checks

- The original single 1,500 ms wait remains. The patch checks one allowance call on a fresh recheck RPC, one wallet submission in total, the original hash on both the error and outcome, the unresolved phase, the nested cause and absence of the raw cause in public text.
- The earlier local version converted the exception to an ordinary value. The revision awaits the recheck once and assigns the error only inside the catch block. Any successful resolution leaves the variable undefined and fails the type assertion. The subsequent `toBe(changed)` requires the actual thrown cause by reference.
- Consider pinning the public message key `transaction.postBroadcast` and retaining the recorded journal snapshot through the stale recheck. The [adjacent success case](https://github.com/djshellshoxxx/GhostPay/blob/5512e01a37ca1ad34715f95b2200a854ddb3f758/apps/web/src/lib/payExec.recheckApproval.test.ts#L70-L84) already checks record preservation.

## Evidence and limits

The coordinator's original web run showed 16 passes and one failure across the two approval files. The failure expected the raw string “checkout changed” and received the existing warning about an unverified broadcast. The revised local patch run recorded 17 passes across those same files. I examined the existing logs and Git objects without duplicating the runs or making a remote change. This is local evidence only.

Staleness occurs during the simulated wait. The test establishes refusal before the next allowance call. It does not establish cancellation of an in-flight read or a fresh settings check after the final successful read. The [checkout caller](https://github.com/djshellshoxxx/GhostPay/blob/5512e01a37ca1ad34715f95b2200a854ddb3f758/apps/web/src/views/Pay.tsx#L1866-L1917) has its own generation and session checks. If the owner needs immediate cancellation semantics, test a suspended allowance read and a settings change during that read as a separate case.
