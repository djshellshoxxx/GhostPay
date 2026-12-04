# Core completion and consolidation — 2026-12-01

## Outcome and exact source

One isolated candidate combines the finalized recovery/navigation, scanner/recovery,
browser readiness and payment-safety work. Original branches and frozen archive refs
remain intact. This is a reviewed and locally verified proposal, not a main merge or
deployment. No claim is made that every outstanding GhostPay feature is complete.

- Main baseline: `0934ea094cb1db90293b74d2d1e9d9324e09a883`.
- Locally tested final implementation: `1993105ee95dad0d2f7a5128fdfab3c494d909d2`.
- Implementation tree: `51938bcf6186738a9baa08bb25836a6013204a80`.
- Task branch: `integration/core-consolidation-20261201`.
- Publication adds this handoff only; its PR records the published commit and exact
  tree comparison. Hosted qualification must use that published head.

| Preserved input | Exact head and contribution |
| --- | --- |
| [#789](https://github.com/djshellshoxxx/GhostPay/pull/789) | `8ce1298ffe1aeec26525e8da42921593b489e6af`; recovery/navigation composition preserving #770, #773, #779 and #776. |
| [#795](https://github.com/djshellshoxxx/GhostPay/pull/795) | `72a5acf7ac7f91721bcc4d45db59ca22112b7914`; held post-sign permit preflight expiry regression. |
| [#796](https://github.com/djshellshoxxx/GhostPay/pull/796) | `f9b0fe3f5d2ddb9d985005505ca18d68904d8ff2`; exact representable router gross/net boundary. |
| [#798](https://github.com/djshellshoxxx/GhostPay/pull/798) | `d8ee7ac062df0905e5616b1440371fce01865caf`; Web Locks browser readiness. |
| [#767](https://github.com/djshellshoxxx/GhostPay/pull/767) | `2166116b98931f631ecc75ea8cf230fcc56c7ef6`; final stalled-digest and late-correct-reply browser regression, missing from #798's earlier donor. |
| [#792](https://github.com/djshellshoxxx/GhostPay/pull/792) | `4c8b0b27d5c0b351bce83b4c664aaead3a6064e1`; finalized scanner follow-up, including #784 at `3f3e69cb0d21033e149d4a0f56852ca874929408` and its #769/#781/#248 donor history. #775 names the same #248 source head; do not double-count it. |

## Delivered behavior and composition repair

- Preserve the recovery file picker, early format/version refusal, safe key-export
  validation, recovery/navigation improvements and beta feature guide from #789.
- Preserve encrypted seller discoveries with their cursor, historical replay before
  accepting a checkpoint, stale-tab protection, lock/cancel guards, archive membership,
  current endpoint consent and post-evidence finality from the finalized scanner stack.
- Complete the #798/#767 combination: retain all seven assertions in the missing
  stalled-digest browser case and extend only its two result arrays for the fifth
  Web Locks row. All prior #798 cases remain present.
- Preserve the post-sign permit-expiry regression: no final RPC, transaction send or
  attempt reservation after expiry.
- Use the exact minimal gross amount at the router's representable boundary. The
  25-basis-point fee and contracts are unchanged.

Independent source reviewers found no blocking issue in the input compositions or
final union. An independent Git-object checker verified 148 implementation paths:
63 pre-scanner core paths + 93 scanner paths - 8 shared paths. Every original donor
remains an ancestor locally; the published integration commit preserves the exact
remote input heads as parents. Unique source blobs and modes match their donors.
AppShell, Pages-devnet and security keys preserve the exact three-way union; all four
catalogs preserve every key/value addition. ACTIVE_WORK retains every source claim
in source order. The sole non-semantic exception is a separate one-byte removal of
an inherited extra LF at the end of BROWSER_LOCKS_READINESS_20261128.md.

No application/contract/dependency/workflow path was added outside the reviewed donor
union. This handoff is the only subsequent path. No contracts, circuits, dependency
versions, chain configuration or release activation changed. No existing main file
was deleted.

## Native verification

Runtime: Node 24.22.3 with the repository's locked TypeScript 5.9.3, Vitest 5.0.5 and
Vite 8.3.5. Existing cached dependencies matched the exact package-lock SHA256
`c01f0fcf4eac914ef6933a2f5f58f6483061c4ca723019e2a69de75c24df38af`.

| Check | Observed result |
| --- | --- |
| Fee regression against main implementation | 41 passed / 2 failed before correction; corrected suite 43/43. |
| Final combined web selection | 40 files, **722/722 passed**, zero skips. Includes all affected recovery/readiness/payment suites and scanner, privacy, checkpoint, disclosure, mock-IDB and lifecycle suites. |
| Final chain-adapters package with coverage | 28 files, **594 passed / 22 existing skips**; thresholds passed: 97.19% statements, 96.59% branches, 98.61% functions, 98.48% lines. |
| Final net-transport package with coverage | Six files, **193/193 passed**; thresholds passed: 97.47% statements, 95.79% branches, 96.44% functions, 97.94% lines. |
| Final private-scan performance acceptance | **1/1 passed**: cold discovery and historical resume, encrypted save/cursor bookkeeping and bounded RPC behavior. Local measurements are not device or network benchmarks. |
| ux-vault package before scanner composition | 18 files, **406/406 passed**, zero skips, with unchanged vault source; coverage thresholds passed: 96.69% statements, 93.42% branches, 99.31% functions, 98.49% lines. |
| Independent recovery utility | **24/24 passed** on the recovery composition; source unchanged by scanner integration. |
| Libraries | Full library build passed; changed chain-adapters and net-transport rebuilt after scanner composition. |
| Final web, chain-adapters and net-transport typed lint | Passed. |
| Final full web build, including web typecheck | Passed; bundle scan verified 20 files. |
| Final lean Pages build and emitted-site verification | Passed; 387 rendered modules and 17 site files passed release-exclusion/site checks. |
| Four locale catalogs | Zero errors; 1,060 translation warnings remain. This is not native-language review. |
| Secret scan, whitespace and independent preservation checks | Passed. |

The final web selection used `vitest run --maxWorkers=2`. Package coverage commands
were `npm run test -w @ghostpay/chain-adapters -- --maxWorkers=2` and
`npm run test -w @ghostpay/net-transport -- --maxWorkers=1`. Performance used
`vitest run --config vitest.nocov.config.ts --maxWorkers=1 src/lib/privateScanPerformance.nocov.test.ts`.
The complete vault rerun used `npm run test -w @ghostpay/ux-vault -- --maxWorkers=1`.

Execution history remains explicit: a first web attempt started before declarations
were built and did not load three suites; the later complete selections passed after
the library build. An unconstrained vault run hit test timeouts during host memory
pressure and was interrupted; the complete serialized run passed all 406 unchanged
tests in 571 seconds. Initial full-web lint/build processes were killed with exit137;
the unchanged full checks passed serialized with bounded Node heaps (3072 MB for lint,
2048 MB for full/lean builds). No assertion, timeout, coverage threshold or CI gate
was weakened to obtain these results.

## Pages artifact and browser limits

The clean lean build records implementation commit
`1993105ee95dad0d2f7a5128fdfab3c494d909d2`, relative asset base and zero enabled payment
chains. Its SHA256SUMS digest is
`cda03533a70c1beaf2cc16a0f23f93b1beb9d9779df5894dc9569d626179c492`.
This was a local build with release-mode guards, not a deployment. No payment
manifest was supplied. All ten stopped products and FUTURE modules were absent
under the emitted-module/file verifier. That verifier's path provenance does not
replace the separately completed source-preservation and changed-path privacy review.

Local application browser acceptance remains unavailable: the installed Chromium
wrapper points to a missing `/usr/lib/chromium/chromium` executable (exit127), and
the standard Playwright download was denied by HTTP403. A browser attempt stopped
at the existing 180-second web-server deadline without executing browser assertions.
No timeout was increased. Full/lean native browser journeys require fresh hosted
qualification of the published combined head. Historical donor browser results do
not certify this new composition, physical devices, external wallets or live Tor.

## Separate shielded repair

Another worker published the source review as [#816](https://github.com/djshellshoxxx/GhostPay/pull/816)
while this iteration ran. Reused that work through the four-path child
[#817](https://github.com/djshellshoxxx/GhostPay/pull/817), rather than publishing a
competing shielded consolidation. Its head is
`0607a4255246ea8dbbb4dd5b5cdeaf6e5fe8f963`, tree
`7d3a383ba314c0b1818143c21b7e49b69ac9d9c4`.
It blocks change authority consumed by withdrawals or ragequits; 14 new native
acceptance cases bring its SDK suite to **141/141**, with coverage/typecheck/lint/build
passed and a separate source review. Its hosted CI was queued at publication.
It is not included in this core candidate and does not activate shielded payments.

## Remaining gates and next worker

1. Refresh main, every candidate head, checks and live ownership. Continue these
   candidates; do not recreate their implementations or open parallel replacements.
2. Inspect resulting-head CI and real full/lean browser logs. Diagnose any failure;
   preserve all assertions/gates. The local 722-case selection is not the full hosted
   web suite. Keep the proposal draft until required qualification is complete.
3. The integration lock remains held at `489f8d50b8382433381b981d00ad9b170197d7e2`,
   generation79, owner `claude-cloud-lead-ghostpay-6a`. Obtain a genuine holder handoff
   or verified owner confirmation the previous writer has stopped, then follow the
   existing atomic release/reacquisition protocol. Expiry alone is not authority.
   No shared source ref, main ref or lock was changed by this iteration.
4. Main's [latest inspected Mythril run](https://github.com/djshellshoxxx/GhostPay/actions/runs/46431688474)
   completed analysis and reported 12 findings (three Medium, nine Low). This is not
   a setup failure or proof of exploitation. Coordinate with #763's existing owner
   for disposition; do not bypass the findings gate or repeatedly rerun for a green
   fluctuation. The latest report differs from its older finding table.
5. Preserve November25 exclusions and shared-core privacy/P14. Keep scanner's
   unavailable-shared-store behavior fail-closed. The separately owned LATE-M1
   fallback redo is not part of this composition. Preserve the journal/Sweep owners.
6. Once legitimately merged and verified on resulting main, reconcile superseded
   PRs with exact ancestry evidence. Preserve source refs and all frozen archives.
   No homepage publication exception or shielded activation is extended here.

Handoff prompt: refresh the exact candidate/head/CI/lease evidence above; complete
resulting-head qualification and independent review; integrate only under legitimate
ownership; retain source histories, shared privacy and every exclusion; record actual
test results and a new exact-head handoff, separating completed source from queued
checks, unmerged proposals and release activation.
