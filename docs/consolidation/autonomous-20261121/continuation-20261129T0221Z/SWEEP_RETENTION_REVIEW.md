# Sweep-consent and idle-session source preservation — 2026-11-29

## Result and limits

The reviewed shared-core Sweep, signing-authority and idle-session portions of donor `2748c9bfd55bd226c7801c15a7acdd955ab70339` are retained or superseded by stronger current-main behavior. No production port is warranted for these slices. The donor branch, `integration/ghostpay-sweep-consent-20261120`, remains preserved and **partially reconciled**; this report does not dispose of every path in its broad composition.

Main is `0934ea094cb1db90293b74d2d1e9d9324e09a883`, tree `1ffed94d3568537da2d0d370136b53f3bb116b9d`. The donor has **seven best common ancestors** with main. `path-inventory.json` lists 229 changed paths, including 103 non-document paths, against the explicitly named ancestor `e0c583be2514b44af7f3b15619fb8160358f1470`. Those counts are an inspection index, not a canonical unique-change set. `source-proof.json` records all seven ancestors and direct donor/main mode/blob pairs for the reviewed files. The direct source comparisons below do not depend on treating a single ancestor as authoritative.

Within that inventory, 28 non-document blobs match main exactly; other blobs differ. Neither different blobs nor missing historical test titles were treated as proof of missing functionality. Existing owners retain direct-sweep, signing/fee, cross-tab integrity, scanner and recovery work. This review did not alter their source, refs or claims.

## Actual source reconciliation

| Reviewed slice | Current-main retention or successor |
| --- | --- |
| `lib/sweep.reviewAuthority.test.ts` | Exact donor/main blob `b1e5c22e708da43efa3d61b85d9272ce136a2bdb`. Original review-authority regression coverage remains present. |
| `lib/sweep.ts` and `lib/sweep.test.ts` | Original current-authority checks, session capture, pre-signature/handoff guards and native-balance checks remain. Later changes refuse an allowlisted-token contract as destination and remove transaction hashes from privacy-sensitive alerts. The original helper tests remain, with the added token-contract case. Restoring the older helper would discard these newer protections. |
| `views/Sweep.quoteLifecycle.test.tsx` | Original test intents remain alongside newer cases. The old busy balance-refresh fixture now uses idle lock to invalidate an in-flight balance because the Read control is intentionally disabled while busy. The stale signature and handoff refusals remain. Quote-refresh setup now waits for the enabled control and completed quote. |
| `views/Sweep.privacy.test.tsx` | RPC disclosure checks remain; unavailable-state wording is more precise, and stale-tab/no-RPC cases are added. |
| `views/Sweep.test.tsx` | The cleared-key case now verifies selection/destination clearing, zero additional RPC, no raw transaction and an empty journal. The held gas-price/session-expiry boundary remains with stronger no-RPC/no-send/empty-journal assertions. Current token fixtures return explicit ABI success; destination-reuse and hash-outside-alert coverage is added. |
| `e2e/sweep.spec.ts` | Exact donor/main blob `782aa57661a8ce4d8db0e98789d6ce5b58c35d25`. Source retained; this run did not execute the browser case. |
| `AppShell.idleClock.test.tsx` and `lib/session.idleLock.test.ts` | Earlier deadline/idle assertions remain, with first-invoice-after-sleep and authority/export cases added. Current shell code retains clock/session-deadline ownership and protects loaded keys lacking a verified external recovery copy. |
| `lib/session.ts` and `lib/keyVault.ts` | Active-session expiry, revocation, asynchronous wiping and key-holder revision safeguards remain. Current code adds credentialed secret export, active-payer version guards, allocation-safe replacement, draft cleanup and vault-identity verification on deletion. A sole imported invoice signer is retained with suspended authority for encrypted recovery; restoring the older unconditional idle wipe would lose recovery material. |
| `e2e/idle-session.spec.ts` | Original browser source is retained with additional boundary coverage. No browser execution is claimed. |

The saved diffs document the surrounding changes, including fixture adaptations. `title-presence.json` is only a mechanical aid; it is not the basis of the semantic conclusions.

## Fresh bounded qualification

The unchanged current-main suites were executed on local #761 composition `64ff0ff375a3ce1ca927cfcf28a6bee7038d4873`, tree `e8e52390e112ce80d098765229658e95ad40f566`. Its production dependencies are byte-identical to the pinned main. The source/test addition for #761 does not alter these suites.

| Suites | Passed | Failed / skipped |
| --- | ---: | ---: |
| Sweep privacy 21, quote lifecycle 89, view 58, review authority 19, helper 100 | 287 | 0 / 0 |
| Idle clock 70 and session idle lock 21 | 91 | 0 / 0 |
| **Total for this retention review** | **378** | **0 / 0** |

Commands, source identities, timestamps, exit codes and log hashes are in `execution.json` and `idle-execution.json`; complete machine results and logs are adjacent. These were bounded local tests with synthetic clocks, keys and RPC fixtures, one Vitest worker and coverage collection disabled for the selected runs. Repository coverage configuration and hosted gates were unchanged. These results do not qualify the old donor tree, the full web suite, browser scenarios or a release.

## Continuation

Retain this semantic overlay alongside the complete per-ref graph and older evidence. Continue the unreviewed portions under the owner-stop exclusions and active ownership boundaries. No whole-branch merge, supersession of all 103 paths or global behavioral unresolved count is asserted. No archive ref, production code, persisted format, deployment or release setting changed.
