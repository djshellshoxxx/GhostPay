# Recovered post-sign permit expiry regression

## Purpose and provenance

Preserve the distinct boundary where the wallet has signed a permit, its static RPC preflight remains pending, and the invoice expires before preparation completes. Current `sendPayment` already checks expiry before another RPC or wallet submission; this PR recovers a missing regression test, not a newly demonstrated product defect.

- Current-main base: `0934ea094cb1db90293b74d2d1e9d9324e09a883`.
- Donor branch: `codex/ghostpay-recovered-lean-checkpoint-20261028`, preserved at `371d235c3e5926014c00e027196b6aa567ea1b82`.
- Donor file: `apps/web/src/lib/payExec.test.ts`, blob `e9463157d9628cba6027f7abb61f284127dfadaf`; reconstructed source first records the test in `71cd067d414888c3a69dace367187b94d74bdf93`.
- Current main test blob: `b05ba0ca1af404943005f441abe12e15ae72fdc8`; recovered candidate test blob: `8014ef9b96edbccf1d9f37d3dc3361c2970b9618`.
- Unchanged production executor blob: `e7473ad7f691ff3ce40d4ce5896a6b0c21dbaffc`.

Only the donor's optional `beforePermitSimulation` fixture seam and one regression are recovered. Every existing test remains, including R04-3 transport-failure behavior. The recovered test retains all original assertions: one signature before the held RPC, invoice expiry during that RPC, permit method and bounded deadline, final expiry refusal, no further RPC, no wallet send and no submitted transaction. It also verifies the current attempt journal remains empty. A preparation race reports unexpected early completion; `finally` releases and settles the deferred fixture after assertion failures.

## Qualification and ownership

On local product commit `1dd5c9b84da89fc4d191980f9ad6199d82d74d27`, tree `958890b83bf90567dc0b160054499ccc1858ad25`, root ran both complete payment-executor suites: **72 + 2 = 74 passed, zero failures or skips**. Changed-file typed ESLint and the full web TypeScript check passed. The later handoff adds documentation only. Exact commands, results, logs, source preservation and independent review records are retained in the existing #380 consolidation ledger under `continuation-20261129T0221Z/`.

The source review examined all 174 open PR heads at the recorded snapshot, 11 distinct executor-test blobs and four extra acceptance-test blobs. No equivalent held-permit seam or active owner was found. #773, #789 and #784 change neither executor path; the earlier permit-clock #744 is merged and an ancestor of main. The task branch records its claim before the test edit. Preserve all later ownership changes and reinspect overlaps before integration.

## Limits and integration

Tests used only synthetic local wallet, token, clock and RPC fixtures. No production file, dependency, workflow, persisted format or excluded product changed. No browser run, full-suite coverage, release qualification, deployment or real-funds test is claimed. Preserve the original mixed donor branch and all archive refs; this narrow extraction does not classify its remaining paths as integrated.

Fresh hosted checks on the published head, independent review, current-main overlap review and an explicitly released cooperative integration lease remain required for a normal merge. Main's unresolved Mythril analysis failure remains a release blocker. Do not take generation 79 merely because its recorded time expired, bypass gates or enable native auto-merge.
