# Home and receipt integration review

**Recommendation** — Proceed with this composition once the coordinator verifies current ownership, the base and hosted checks. The [earlier review](home.md) identified one discrepancy in cache behavior. The correction resolves it. No other source blocker was found.

| Reviewed object | Pin |
|---|---|
| Base | [713a47beb603a12bf8d5db144301fd0796528328](https://github.com/djshellshoxxx/GhostPay/commit/713a47beb603a12bf8d5db144301fd0796528328) |
| #1390 | [90c328ca2ee37dcc96b887e000ba69bb21ee39e2](https://github.com/djshellshoxxx/GhostPay/commit/90c328ca2ee37dcc96b887e000ba69bb21ee39e2) |
| #1391 | [25918a9608615abdf063c3404a4cfcfb51919283](https://github.com/djshellshoxxx/GhostPay/commit/25918a9608615abdf063c3404a4cfcfb51919283) |
| Composed head | [0608556fe937cbe92e83683fb984da2e9ac70942](https://github.com/djshellshoxxx/GhostPay/commit/0608556fe937cbe92e83683fb984da2e9ac70942) |
| Tree | `9ea50d178aa243df1b94f724eb9cc88be9456bdb` |

## Correction and independent tests

The [common resolver](https://github.com/djshellshoxxx/GhostPay/blob/0608556fe937cbe92e83683fb984da2e9ac70942/apps/web/src/lib/release.ts#L13-L27) checks origin and script URL eligibility before either read. The [cached path](https://github.com/djshellshoxxx/GhostPay/blob/0608556fe937cbe92e83683fb984da2e9ac70942/apps/web/src/lib/release.ts#L128-L149) now rejects an incompatible base before consulting or changing the table. Valid concurrent calls continue sharing a fetch, with rejection eviction. Checking the response against the resolved URL's origin preserves the initial document-origin comparison. The uncached default remains `no-store` and Home still uses `no-cache`. Both [regression cases](https://github.com/djshellshoxxx/GhostPay/blob/0608556fe937cbe92e83683fb984da2e9ac70942/apps/web/src/lib/release.test.ts#L213-L232) check the number of calls.

I compared the loaded TypeScript file byte for byte with the reviewed commit and ran four independent Node 24.22.3 checks with a synthetic fetch and a local Response. Both sequences passed in both `no-store` and `no-cache` modes.

1. An accepted absolute script URL was followed by an incompatible document and then the same script resolved relatively from a valid base. The incompatible call rejected. The valid calls shared one fetch.
2. An incompatible call and an immediate valid call used the same fetch function and absolute script URL. The incompatible call rejected. The valid call and a subsequent relative read succeeded. The exact request list contained only the intended URL and cache mode once.

The coordinator's focused logs separately recorded two failures before correction, 28 of 28 release tests passing afterward and 60 of 60 tests passing in the suite including Home. The runs overlap.

## Scope checks

Both source heads are ancestors. All seven paths outside the claim log had their donor blobs at the merge parent `c34b6a87beeb7a133f908fb94fc65c299563ea7f`. The final correction changed only the release helper and its tests. The Home implementation and component test, receipt test and both historical status updates retain their donor blobs. The diff contains precisely the union of the two donor path sets. It changes no deployment workflow, dependency, contract, payment code or V1 runtime.

I checked the scoped claim additions against their individual diffs in order. The integration claim adds five lines and the original claims add eleven and twelve lines, with zero removals. Whitespace checks against the base and both sources passed. Review GP-0102B-REV-B was independent and AI-assisted. Live PR status, approvals, merged-tree verification and hosted checks remain with the coordinator.
