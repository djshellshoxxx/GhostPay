# Independent permit-expiry donor specification and safety review

**Approved for the bounded test-only recovery scope. No blocking source/specification finding.** Reviewed on 2026-11-29 UTC. This is independent source review plus inspection of the root worker's saved execution evidence; the reviewer did not execute product tests or mutate GitHub.

## Exact inputs

- Current main: `0934ea094cb1db90293b74d2d1e9d9324e09a883`.
- Reviewed candidate: `1dd5c9b84da89fc4d191980f9ad6199d82d74d27`.
- Reviewed tree: `958890b83bf90567dc0b160054499ccc1858ad25`.
- Candidate test blob: `8014ef9b96edbccf1d9f37d3dc3361c2970b9618`.
- Original donor: `371d235c3e5926014c00e027196b6aa567ea1b82`, `apps/web/src/lib/payExec.test.ts` blob `e9463157d9628cba6027f7abb61f284127dfadaf`.
- Main test blob: `b05ba0ca1af404943005f441abe12e15ae72fdc8` (a blob, not a main commit).
- Production executor blob on both main and candidate: `e7473ad7f691ff3ce40d4ce5896a6b0c21dbaffc`.

Current-main `AGENTS.md` and `STOP_WORK_20261125.md` were read. The complete comparison against main changes only `apps/web/src/lib/payExec.test.ts` and the additive `docs/ai/ACTIVE_WORK.md` claim. Main is an ancestor of the candidate; original donor refs are unchanged by this review. The other worker's ownership census is treated as its attributed evidence, not a census repeated by this reviewer.

## Specification correspondence

The donor's useful obligation is to cover time passing during the static permit RPC **after** a permit signature. Current `preparePayment` checks time immediately after wallet signing, then awaits permit classification; the successful permit build retains the originally bounded deadline. Current `sendPayment` runs its invoice-expiry guard before buffer reads, payment simulation, attempt submission or wallet send, and repeats freshness guards across later awaits. `boundedDeadline` remains limited to the invoice's last payable second. This extraction tests that existing protection; it does not establish a newly discovered production defect or authorize a runtime change.

The recovered test retains all substantive donor assertions:

- Exactly one synthetic signature is observed while the permit simulation is held.
- The injected clock advances to invoice expiry before that held call returns.
- Preparation produces `payERC20WithPermit`, with its deadline still before invoice expiry.
- Final send rejects specifically for invoice expiry.
- RPC call count does not increase after preparation.
- No `eth_sendTransaction` occurs and the mock wallet has no submitted transaction.

The current in-memory journal helper adds a useful assertion that no payment attempt is reserved. The fixture and wallet are synthetic; no live RPC, deployed target or real funds are involved.

## Fixture, lifecycle and existing coverage preservation

The only shared fixture extension is the optional `beforePermitSimulation` hook. It runs after the existing explicit revert and `permitTransportFails` branches. Every pre-existing fixture state and test assertion remains intact, including both R04-3 tests that distinguish RPC transport failures from permit invalidity or fallback.

The `Promise.race` exposes an unexpected early preparation resolution or rejection instead of waiting only for the gate-entry signal. Its `finally` block releases the deferred gate and awaits settlement of the preparation promise, so intermediate assertion failures do not leave that held work outstanding. The cleanup catch does not swallow an assertion/rejection already propagating from the try block. Existing session/global cleanup remains unchanged.

There are no production, dependency, workflow, timeout, persisted-format or stopped-product changes. The test uses the approved EVM payment path; it does not revive fiat conversion, multi-chain routing or any of the other eight excluded products. Existing security and release gates remain in force.

## Inspected root execution evidence

The records under `run29/permit-review` identify this exact candidate commit/tree. The JSON result and log agree on **two complete test files: 72 payment-executor tests plus two acceptance tests, 74/74 passed, zero failed/pending/todo tests**. The run is scoped and used `--coverage.enabled=false`; it is not a full-web coverage or release qualification. Changed-file typed ESLint and full web TypeScript both exited 0. The typecheck log contains an npm environment-config warning, not a TypeScript failure.

This reviewer inspected the execution records, test JSON and logs and did not rerun them. `permit/QUALIFICATION_EVIDENCE_REVIEW.json` records file hashes and the checks performed. Fresh exact-head hosted checks and normal independent integration/lease requirements remain outstanding.

## Nonblocking source-record clarifications

The donor blob identity and the actual saved excerpts were independently checked. Two presentation details in the earlier `permit-test-candidate.json` should be explicit when that metadata is published:

1. Its `test_sha256` value `c1cae67a...` hashes the excerpt **without its final LF**. The saved file, including that LF, hashes to `48572433a7c16927e89668ff829368a0e4bbc08467017aa2a4cf87e0c3900f3f`. The content matches donor lines 485–517 exactly.
2. The saved fixture excerpt is donor lines **407–459**; the earlier end value 460 would also include the following test declaration. The saved fixture's bytes and recorded SHA-256 `bd4070d1...` are correct.

These do not change the source/specification verdict. `permit/REFERENCE_PROOF.json` records the raw and LF-normalized hashes, corrected exact excerpt boundaries, candidate/main source identities, and unchanged production blob. Do not describe the LF-normalized hash as the saved file's raw digest.
