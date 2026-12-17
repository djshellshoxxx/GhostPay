# C10 unsigned digest receipt qualification

Date: 2026-12-08 Pacific. Worker: independent `claims_review` task delegated by the C10 root coordinator.

## Scope and source

This record concerns `@ghostpay/ux-receipts`, whose receipts have an unauthenticated SHA-256 digest. It does not establish seller authenticity, invoice settlement, balance credits, or P12 proof qualification. The existing `digest_not_signature` caveat remains required for every result, including injected-chain corroboration.

The published red-regression checkpoint is `03caa06507b871a4d27638800b7b6e53831aaabd` in PR #898. These subsequent working-tree blobs were tested before the coordinator's publication:

| Path | Git blob |
| --- | --- |
| `packages/ux-receipts/src/verify.ts` | `5fa563d7fa667d2e4fb69f037ca5255611db9b21` |
| `packages/ux-receipts/src/verify.c10-options.test.ts` | `d5f6395320476f660c49ad67d3c863a4bf30313b` |
| `packages/ux-receipts/src/verify.c10-qualification.test.ts` | `fbb0ea8ff03765f2a0f17f0b6e70ecee519d5f79` |

Existing verifier ownership claims were checked before the production repair: the receipt-input-snapshot (`d6c24db69`), shared-payment-utilities (`62d8ff681`) and FC04-hardening (`d05108873`) branch heads are ancestors of current main. The C10 coordinator added `verify.ts` to the current ownership record after reproduction. Other receipt, archive, payment and P12 owners' files were not edited.

## Reproduced defect and repair

The receipt itself was already snapshotted, but `nowMs`, `maxSkewMs`, the verifier and its method were read after asynchronous WebCrypto hashing. Four new regressions failed on the unchanged verifier: changing the time or skew bypassed the initial future-date policy; replacing the verifier or its lookup method redirected the pending query and changed `not_found` into `confirmed`.

The repair captures time-policy values and binds the original lookup method to its original receiver before the first `await`. A later operation can intentionally use new options. Throwing verifier/method accessors and present malformed verifiers produce `unavailable`, not `not_checked`. Invalid shape or digest never invokes a chain lookup. This does not deep-copy a provider's internal mutable state or replace caller-owned cancellation/session authorization.

## Executed checks

Environment: Node `v24.22.3`, Vitest `5.0.5`, fast-check `4.10.2`, existing locked workspace dependencies. Context7 was requested for fast-check `4.10.2`; it explicitly served the closest indexed `v4.10.3` documentation for `asyncProperty`, seeded `assert`, `numRuns` and failure reproduction. No dependency version changed.

Commands run from `packages/ux-receipts`, unless indicated otherwise:

| Command | Outcome |
| --- | --- |
| `npx vitest run src/verify.c10-options.test.ts --no-coverage` before repair | 4 failed / 0 passed / 0 skipped, expected regression reproduction |
| Same command after repair and added failure controls | 11 passed / 0 failed / 0 skipped |
| `npx vitest run src/verify.c10-qualification.test.ts --no-coverage` | 2 passed / 0 failed / 0 skipped; first campaign execution |
| `npx vitest run --coverage --silent=false --reporter=verbose` on final blobs above | 10 files, 184 passed / 0 failed / 0 skipped, 7.95 s |
| `npm run typecheck --workspace @ghostpay/ux-receipts` from repository root | Passed |
| `npm run lint --workspace @ghostpay/ux-receipts` from repository root | Passed; an initial unbound-method diagnostic was repaired by reading the runtime method with `Reflect.get` and immediately binding it |
| `git diff --check` | Passed |

Coverage on final full-package run: statements 99.76% (424/425), branches 98.32% (410/417), functions 98.14% (53/54), lines 99.69% (326/327). Original thresholds are unchanged. Earlier executions and the final full-package run overlap and must not be added as unique test counts.

## Generated boundary campaign

Final full-package execution: **10,000 cases**, seed **`0x0c100001` / `202375169`**, zero counterexamples. Actual hashing uses WebCrypto. A 16-receipt synthetic Sepolia corpus supplies distinct transaction hashes, amounts and memos. fast-check generates corpus choice, response mode and mutation salt. Every case mutates the caller's receipt after verification starts; lookup queries must remain exactly `{chain, txHash}` for the original receipt. Assertions on queries are outside the injected callback so verifier exception containment cannot hide a failed test assertion.

| Mode | Executed cases | Required result |
| --- | ---: | --- |
| Unavailable | 992 | Unverified, unavailable |
| Not found | 991 | Chain problem |
| Unconfirmed matching amount | 1,004 | Chain problem, unconfirmed |
| Confirmed matching disclosed facts | 1,014 | Existing chain-corroboration result; digest caveat retained |
| Mismatched amount | 657 | Chain problem, mismatch |
| Unknown status | 674 | Unavailable |
| Nonboolean confirmation | 667 | Unavailable |
| Numeric amount plus matching recipient | 676 | Unavailable; no partial-match success |
| Rejected adapter with synthetic sensitive detail | 806 | Unavailable; error detail absent from report |
| Mutated digest | 845 | Invalid; zero lookup calls |
| Evidence getter mutates original input | 852 | Mismatch against captured input |
| Confirmed transaction without comparable facts | 822 | `tx_exists_only`, unverified |

Total injected lookups: **9,155**. Observed `fetch` calls: **0**. Reports contain neither the synthetic adapter detail nor synthetic receipt memos. The property uses a fixed seed; fast-check reports a reproduction path automatically on failure. No failure path exists for this passing campaign.

## Stress campaign

Final full-package execution: **10,000 verification operations**, 2,000 at each concurrency level **1, 2, 5, 10, 25**. Every operation imports real exported JSON and recomputes its digest. Each batch holds all injected lookups, then completes them in reverse order. Outcomes are checked against each original operation, not completion order. Maximum pending lookups: **25**; pending at completion: **0**.

Actual outcomes: 2,500 confirmed fact matches, 2,500 unconfirmed, 2,500 not found, 2,500 rejected-provider/unavailable. No unexpected `fetch` calls. Elapsed: **2,760 ms** in this coverage-enabled run.

Observed process memory, bytes: heap start 32,233,808; heap end 21,434,928; sampled peak heap 61,228,888; RSS start 125,841,408; RSS end 140,546,048; sampled peak RSS 140,652,544. These measurements describe this bounded Node run. They do not prove absence of browser leaks or whole-application memory growth; garbage collection was not forced and no browser budget is inferred.

## Evidence and limits

Raw local red log SHA-256: `41a194ff419f8b125dbcc8cf180a5f4611132a007fbd75722703985c9d01f43c` (`c10-unsigned-options-red.log`). Final full-package log SHA-256: `201c2fe5e7048c8e3f1e3b3857ff8e476cd3f59eb63780a759c15285ce6bef2b` (`c10-unsigned-full.log`). The coordinator retains these logs with the mission's artifacts; the compact counts and source pins are preserved here.

This pure library has no storage, invoice-paid mutation, account model, session lock or production network adapter. The tests do not claim those application boundaries, native browser acceptance, external provider correctness, seller signatures or genuine on-chain settlement. All inputs and chain responses are synthetic. The signed seller receipt campaign and browser evidence remain separate. Mandatory #796/#873/#886 dependency integration, current combined CI and integration authority still gate full C10 completion.
