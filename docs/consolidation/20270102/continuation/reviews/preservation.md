# Preservation of #1378 after the provider and checkout changes

**Decision — No loss of the reviewed behavior found in these four paths.** Main after #1393 preserves the earlier lock, chain-verification, checkout and scan safeguards. The proposed checkout merge retains the same safeguards. This is a source comparison. It does not certify runtime behavior or release readiness.

GP-0102B-REV-C4 · independent AI review · 2 January 2027 · `review/0102b-review-c`

| Reference | Commit |
|---|---|
| Starting main | `77188aad61f1608da73f7224f53f4c8955e5ed20` |
| [#1378 result](https://github.com/djshellshoxxx/GhostPay/commit/45e350ce37cd6d26070419dc59905b55fc695f40) | `45e350ce37cd6d26070419dc59905b55fc695f40` |
| First report | `8adaf129f9abd1f226d92150bf1d29f470bdf096` |
| [#1385 result](https://github.com/djshellshoxxx/GhostPay/commit/713a47beb603a12bf8d5db144301fd0796528328) | `713a47beb603a12bf8d5db144301fd0796528328` |
| [#1393 result](https://github.com/djshellshoxxx/GhostPay/commit/854a48c6aaa64f5a532252accbb04260eb69c4df) | `854a48c6aaa64f5a532252accbb04260eb69c4df` |
| Pay candidate | `606c4b132d3eb5ffce38b4a84c7b614acf1fa69b` |
| Pay tree | `6af642da5d1c00f295474e2b8e7b41ebe34c2734` |

## Comparison

I matched the first report's `path-provenance.json` against the four #1378 merge blobs and the last reported main. For each original addition I applied the later diff's line offsets, checked that subsequent deletions did not intersect it, and compared the bytes in place, including line endings. All 34 added regions with 143 total lines remain intact on both current main and the candidate. All four files retain mode 100644. #1385 changed three of the files. #1393 changed none. Among these four the checkout candidate changes only Pay.

| Under `apps/web/src/` | Original additions | #1378 blob | Main after #1393 | Pay candidate |
|---|---:|---|---|---|
| AppShell.tsx | 75 lines | `31ead858e890` | `49c0e14f29ed` | `49c0e14f29ed` |
| lib/manifest.ts | 3 lines | `7593551b5bb4` | `c23d13304337` | `c23d13304337` |
| views/Pay.tsx | 59 lines | `335a73fdbb36` | `335a73fdbb36` | `85b3796aaaff` |
| views/Scan.tsx | 6 lines | `6f3f15a75bd1` | `d8e1fdf244dc` | `d8e1fdf244dc` |

## Interactions

- **AppShell and Pay.** [Lock handling](https://github.com/djshellshoxxx/GhostPay/blob/854a48c6aaa64f5a532252accbb04260eb69c4df/apps/web/src/AppShell.tsx#L368-L439) still suspends the session and proceeds to sole-copy handling if the history edit fails. A plain public invoice retained on idle remains revocable by a manual lock. The later [duplicate RPC check](https://github.com/djshellshoxxx/GhostPay/blob/854a48c6aaa64f5a532252accbb04260eb69c4df/apps/web/src/AppShell.tsx#L573-L596) precedes the client cache and is separate from lock handling. Candidate Pay lines 555–651 still clear sensitive checkout state even if the URL cannot be scrubbed. The browser may continue to show the hash.
- **Manifest and checkout.** The [primary chain check and error mapping](https://github.com/djshellshoxxx/GhostPay/blob/854a48c6aaa64f5a532252accbb04260eb69c4df/apps/web/src/lib/manifest.ts#L148-L184) remain intact. Shared client sources now also cause refusal of secondary corroboration. In Sepolia review the bundled manifest stays absent. The checkout's new unreadable-settings refusal does not remove the rechecks after a failed refresh. See candidate Pay lines 1366–1376, 1556–1566 and 1815–1823. A repaired settings read clears only its own error. Revocation for an existing allowance and the public payment outcome on idle retain their prior conditions.
- **Scan.** The [replay disclosure check](https://github.com/djshellshoxxx/GhostPay/blob/854a48c6aaa64f5a532252accbb04260eb69c4df/apps/web/src/views/Scan.tsx#L567-L618) interrupts a previously undisclosed block before the new duplicate-endpoint check and before either handshake. It still disables automatic checking. If the selected route requires a configured secondary, its failure still prevents proceeding with the primary alone.

## Focused verification for the coordinator

The checkout suite already selects `src/views/Pay.test.tsx`, `src/views/Pay.allowance.test.tsx` and `src/views/Pay.privacy.test.tsx`. The first two retain exactly their #1378 blobs. The third includes the new refusal cases. Complement them with these paths relative to `apps/web` on the same candidate.

| Interaction | Existing tests |
|---|---|
| Idle and manual lock, refused browser history writes, retained public fragment | `src/AppShell.idleClock.test.tsx`, `src/components/SessionPresentationBoundary.test.tsx`, `src/lib/useWalletPrivacy.test.tsx` |
| Provider cache and chain or source mismatches | `src/AppShell.rpcTiming.test.tsx`, `src/lib/manifest.reasons.test.ts`, `src/lib/manifest.test.ts` |
| Replay disclosure and effective endpoint selection | `src/views/Scan.contactResume.test.tsx`, `src/views/Scan.privacy.test.tsx` |

I used local Git objects and prior evidence only. I did not rerun tests or modify the application. The earlier recovery findings and owner decisions remain separate.
