# Open PR consolidation ledger (2026-12-03)

Canonical ledger for the 2026-12-03 consolidation pass (integration lease generation 80). Every PR open at the start of the pass is listed once with its classification, the action taken or planned, and its current owner. Classifications come from an automated per-PR review against main `09af80e3`. Each proposed closure was re-checked by an adversarial reviewer, and only verified closures were executed; 42 proposed closures were refuted and moved to salvage owners. GhostPay is experimental, testnet-only and not audited. Nothing here is a release or security claim.

- **batch #832**: integrated into main by the lead through PR #832 once its required CI passes on the exact head.
- **W-A..W-M**: sibling salvage sessions. Each ports unique work onto one fresh branch and draft PR. The lead alone merges, then retires the source PRs with evidence.
- **HOLD / OWNER DECISION**: left untouched until the owner decides ([stop-work record](../ai/STOP_WORK_20261125.md)).

Totals: CLOSED: 46; HOLD: 12; OWNER DECISION: 18; merged via batch #832 (pending CI): 9; sibling salvage W-A: 2; sibling salvage W-B: 6; sibling salvage W-C: 11; sibling salvage W-D: 15; sibling salvage W-E: 9; sibling salvage W-F: 23; sibling salvage W-G: 5; sibling salvage W-H: 15; sibling salvage W-I: 15; sibling salvage W-J: 7; sibling salvage W-K: 9; sibling salvage W-L: 4; sibling salvage W-M: 1.

| PR | Branch | Title | Classification | Recommended | Status / owner |
|---|---|---|---|---|---|
| #831 | `future/p12-selective-disclosure-isolated` | feat(p12): dormant selective-disclosure statements and local verifier (experimental) | merge-ready | batch-merge | batch #832: P12 dormant verifier + M1 replay-retention fix |
| #830 | `future/p06-key-role-isolated` | P06: dormant least-privilege key-role separation (isolated, not integrated) | merge-ready | batch-merge | OWNER DECISION: P06 keystore review |
| #829 | `nodata/laughing-mccarthy-gtocg7` | [HOLD] P04: dormant encrypted authenticated offline invoice provider (experimental) | owner-held | hold | HOLD: P04 HOLD |
| #827 | `fix/static-guides-back-to-top` | fix(web): repair CDL link without weakening privacy gates | (opened by this pass) |  | batch #832: CI repair + quick wins |
| #826 | `codex/ghostpay-research-documentation-ux-46839348748` | docs: independent GhostPay documentation-ux research 46839348748 | fully-superseded | close-superseded | CLOSED: verified superseded/obsolete; evidence comment on the PR |
| #825 | `codex/ghostpay-research-security-review-46839348748` | docs: independent GhostPay security-review research 46839348748 | fully-superseded | close-superseded | CLOSED: verified superseded/obsolete; evidence comment on the PR |
| #824 | `codex/ghostpay-research-acceptance-tests-46839348748` | docs: independent GhostPay acceptance-tests research 46839348748 | fully-superseded | close-superseded | CLOSED: verified superseded/obsolete; evidence comment on the PR |
| #823 | `codex/ghostpay-research-release-qualification-46839348748` | docs: independent GhostPay release-qualification research 46839348748 | fully-superseded | close-superseded | CLOSED: verified superseded/obsolete; evidence comment on the PR |
| #822 | `fix/late-m1-presence-20261202` | fix(scan): checkpoint past unopenable storage only for a scope recorded without a vault (L | conflicting-unique | owner-decision | OWNER DECISION: older-tab risk |
| #821 | `fix/journal-checkpoint-20261202` | fix(web): journal and scan-checkpoint findings LATE-M1, QA-I1, REV-I6 (fail closed) | conflicting-unique | owner-decision | OWNER DECISION: older-tab risk |
| #820 | `audit/core-privacy-retention-20261202` | release: shared-core privacy retention and stopped-product dormancy gate | conflicting-unique | finish-then-merge | W-D overlap report |
| #819 | `audit/mythril-disposition-gate-20261202` | audit: owner-approvable Mythril disposition gate (stays red until owner approval) + decisi | conflicting-unique | owner-decision | OWNER DECISION: Mythril dispositions |
| #818 | `integration/core-consolidation-20261201` | integration: consolidate recovery, scanner, payment safety and browser readiness | conflicting-unique | finish-then-merge | W-D core consolidation #818 |
| #816 | `finish/shielded-source-review-20261201` | feat(pool): consolidate reviewed browser proving and encrypted recovery | conflicting-unique | finish-then-merge | W-B shielded pool stack |
| #815 | `claude/modest-tesla-wzgtf3` | release: verify shared-core privacy retention in the lean site | near-complete | finish-then-merge | W-D overlap report |
| #814 | `claude/haiku-wave-2-handoff-qepfoe` | docs: wave 2 frontier status, nightly diagnosis, handoff markers | fully-superseded | close-superseded | CLOSED: verified superseded/obsolete; evidence comment on the PR |
| #813 | `claude/dazzling-johnson-6g96er` | metadata-hardening: finish, full audit and cross-engine smoke (supersedes #643) | near-complete | finish-then-merge | W-A metadata-hardening |
| #812 | `codex/ghostpay-research-documentation-ux-46538536983` | docs: independent GhostPay documentation-ux research 46538536983 | fully-superseded | close-superseded | CLOSED: verified superseded/obsolete; evidence comment on the PR |
| #811 | `codex/ghostpay-research-acceptance-tests-46538536983` | docs: independent GhostPay acceptance-tests research 46538536983 | fully-superseded | close-superseded | CLOSED: verified superseded/obsolete; evidence comment on the PR |
| #810 | `codex/ghostpay-research-security-review-46538536983` | docs: independent GhostPay security-review research 46538536983 | fully-superseded | close-superseded | CLOSED: verified superseded/obsolete; evidence comment on the PR |
| #809 | `codex/ghostpay-research-release-qualification-46538536983` | docs: independent GhostPay release-qualification research 46538536983 | fully-superseded | close-superseded | CLOSED: verified superseded/obsolete; evidence comment on the PR |
| #808 | `fix/pool-withdrawal-note-scope-20261130` | fix(pool-sdk): bind withdrawal note to recovery scope and seed | fully-superseded | close-superseded (closure refuted) | batch #832: CI repair + quick wins |
| #807 | `fix/pool-sync-batch-preflight-20261130` | fix(pool-sdk): reject malformed sync batches before mutating recovery state | fully-superseded | close-superseded (closure refuted) | batch #832: CI repair + quick wins |
| #806 | `dependabot/npm_and_yarn/npm-minor-patch-eb4181ac56` | deps: bump the npm-minor-patch group across 1 directory with 13 updates | dependency-bump | owner-decision | OWNER DECISION: dependency bump |
| #805 | `test/pool-combined-browser-qualification-20261129` | test: qualify combined shielded browser proofs on pinned circuits | partially-superseded | hold | W-B shielded pool stack |
| #804 | `test/pool-browser-acceptance-oracle-20261129` | test(pool-circuits): require real proof verification and negative control | near-complete | batch-merge | W-B shielded pool stack |
| #803 | `test/pool-browser-fixture-preflight-20261129` | test(pool-circuits): pin browser proof fixture provenance | near-complete | batch-merge | W-B shielded pool stack |
| #802 | `fix/pool-note-store-validation-20261129` | fix(pool-sdk): validate shielded note records and seed backup costs | merge-ready | batch-merge | W-B shielded pool stack |
| #800 | `test/journal-qa-i1-rev-i6-boundaries-20261129` | test(web): pin QA-I1 corrupt-mirror and REV-I6 capacity safety invariants | merge-ready | batch-merge | OWNER DECISION: REV-I6 journal limit design vs #821; txDigest |
| #799 | `feat/shielded-browser-prover-20261128` | feat(pool-prover): add cancellable browser proof workers | merge-ready | batch-merge | W-B shielded pool stack |
| #798 | `feat/browser-web-locks-self-check-20261128` | Complete browser readiness checks with a bounded Web Locks probe | merge-ready | batch-merge | batch #832: Web Locks readiness (CDL allowlist entry reverted) |
| #797 | `fix/stress-evidence-continuation-20261129` | Fix stress replay result integrity and diagnostic capture | near-complete | finish-then-merge | W-C UX/recovery stack |
| #796 | `automation/20261129-fee-boundary/root/gross-for-net` | Fix gross-for-net at the representable router boundary | merge-ready | batch-merge | W-D core consolidation #818 |
| #795 | `test/permit-postsign-expiry-donor-371d235-20261129` | test: retain invoice expiry during post-sign permit preflight | merge-ready | batch-merge | batch #832: CI repair + quick wins |
| #794 | `fix/owner-sweep-lint-20261128` | Fix redundant sweep test casts on #772 | unfinished | owner-decision | W-C UX/recovery stack |
| #793 | `fix/owner-sweep-browser-20261128` | test: align sweep browser assertions with transaction handoff | unfinished | owner-decision | W-C UX/recovery stack |
| #792 | `integration/owner-scan-followup-20261128` | Correct scanner recovery acceptance fixtures and disclosure evidence | near-complete | finish-then-merge | W-D core consolidation #818 |
| #791 | `docs/owner-beta-readiness-20261128` | docs: reconcile beta acceptance, privacy status and fee baseline | docs-useful | finish-then-merge | W-H docs salvage (sources of #833) |
| #790 | `fix/owner-device-lab-20261128` | Harden the device compatibility lab snapshot server | near-complete | finish-then-merge | OWNER DECISION: device lab hardening (stacked on #783) |
| #789 | `integration/owner-priority-20261128` | Integrate recovery and navigation improvements | merge-ready | batch-merge | W-D core consolidation #818 |
| #788 | `nodata/brave-clarke-nwzz0s` | docs: refresh handoff on current main and add execution prompt | partially-superseded | salvage-into-new | W-H docs salvage (sources of #833) |
| #787 | `nodata/beautiful-heisenberg-25ikdy` | docs and verification: final completion record, and the independent verifier carried from  | docs-useful | salvage-into-new | OWNER DECISION: verifier harness + completion record (overlaps #665) |
| #786 | `nodata/tender-mccarthy-a61kj6` | docs(engineering): record the REV-I5 and F1 merges, close their claims, note REV-I6/QA-I1  | partially-superseded | finish-then-merge | OWNER DECISION: REV-I5 record + REV-I6 options (input to #800 decision) |
| #785 | `claude/release-qual-cloud-20261125` | test(web): claims and refund/expiry wording guard + cloud release qualification | docs-useful | salvage-into-new | W-H docs salvage (sources of #833) |
| #784 | `integration/scan-recovery-769-781-248` | Integrate durable seller discovery with recovery archives and current RPC consent | conflicting-unique | finish-then-merge | W-D core consolidation #818 |
| #783 | `qa/device-browser-matrix-20261128` | Add the device, OS and browser compatibility lab | docs-useful | owner-decision | OWNER DECISION: device compatibility lab tooling |
| #782 | `pages/recovery-sample-mobile-qa` | Add a Home backup-restore shortcut and read-only sample invoice | unfinished | owner-decision | W-C UX/recovery stack |
| #781 | `fix/payment-finality-scan-consent` | Recheck seller payment finality and scan RPC consent | merge-ready | batch-merge | W-D core consolidation #818 |
| #780 | `ux/audit-settings-scan-navigation` | Keep Scan results, protect Settings drafts and support private Back and Forward | unfinished | hold | W-C UX/recovery stack |
| #779 | `claude/ghostpay-consolidation-9xhtxg-spec18-lows` | Spec 18 export: check every key before dedupe (CR-1); report later format versions as unsu | near-complete | finish-then-merge | W-D core consolidation #818 |
| #778 | `pages/approve-one-feature-guide-demo` | Record the owner decision for one payments-disabled Pages release | docs-useful | owner-decision | OWNER DECISION: ADR-0029 payments-disabled Pages release |
| #777 | `automation/20261128/bug/netstate-reconnect-clock-skew` | fix(ux-core): clear obsolete clock-skew evidence after reconnect | near-complete | batch-merge | batch #832: CI repair + quick wins |
| #776 | `pages/current-beta-feature-guide` | Show the current beta features on the Circuit Drift Labs Pages homepage | merge-ready | batch-merge | W-D core consolidation #818 |
| #775 | `chatgpt/ghostpay-private-scan-completion-20261119` | Qualify the private scanner repair at the exact #248 head | docs-obsolete | close-obsolete (closure refuted) | W-D core consolidation #818 |
| #774 | `qa/direct-sweep-live-clock-20261128` | Keep the direct-sweep review deadline live through RPC checks and handoff | partially-superseded | salvage-into-new | W-C UX/recovery stack |
| #773 | `ux/nov28-recovery` | Recognize seller recovery files before requesting a passphrase | near-complete | finish-then-merge | W-C UX/recovery stack |
| #772 | `ux/nov28-sweep` | Review direct sweep fees and net proceeds before confirming | near-complete | finish-then-merge | W-C UX/recovery stack |
| #771 | `ux/nov28-export` | Stop seller payment-key export RPC reads when Cancel is pressed | fully-superseded | close-superseded (closure refuted) | W-D core consolidation #818 |
| #770 | `fix/beta-usability-recovery-guides` | Correct recovery guidance and improve Settings, receipt actions, and invoice editing | merge-ready | batch-merge | W-D core consolidation #818 |
| #769 | `fix/scan-consent-and-export-cancel-70458ebe` | Stop recovery address retries on cancel and recheck token-scan consent | near-complete | finish-then-merge | W-D core consolidation #818 |
| #767 | `automation/20261127/bug/browser-digest-deadline` | fix(web): bound stalled browser capability digest probe | merge-ready | batch-merge | batch #832: CI repair + quick wins |
| #766 | `codex/beta-control-tooltips` | Explain controls throughout the GhostPay payment and recovery beta | conflicting-unique | finish-then-merge | W-M control tooltips |
| #765 | `fix/stress-runner-volume-crash` | test(stress): preserve replay results incrementally | near-complete | finish-then-merge | W-C UX/recovery stack |
| #764 | `audit/nov27-hosted-erc20-verification` | Qualify the audit candidate with the ERC-20 matrix and independent payment-state verifier | partially-superseded | salvage-into-new | W-C UX/recovery stack |
| #763 | `audit/nov27-mythril-fee-read` | Disposition Mythril PC 2272 and verify fee accounting across a read outage | near-complete | hold | W-G deploy-safety + contract tests |
| #761 | `test/quick-hide-donor-300-20261127` | test(web): recover applicable quick-hide regressions from #300 | merge-ready | batch-merge | batch #832: CI repair + quick wins |
| #760 | `nodata/optimistic-maxwell-epuo8f` | docs(consolidation): close out rec 2 after #717 landed | docs-useful | batch-merge | W-H docs salvage (sources of #833) |
| #753 | `test/erc20-pages-recovery-20261127-27c1` | test: qualify ERC-20 Pages payment and fresh-browser recovery | merge-ready | batch-merge | W-C UX/recovery stack |
| #726 | `automation/20261126T1728Z/bug/exact-payment-tolerance` | fix(ux-flow): validate tolerance on exact payments | fully-superseded | close-superseded | CLOSED: verified superseded/obsolete; evidence comment on the PR |
| #722 | `nodata/inspiring-shannon-2ehl3u` | docs(user): beta exclusion notice and locale-completion claim | near-complete | finish-then-merge | W-H docs salvage (sources of #833) |
| #720 | `claude/vibrant-cori-scu18b` | Router: payERC20WithPermitAndBuffer entry point (spec 13 section 2, ADR-0030); L2-I4 two-p | conflicting-unique | finish-then-merge | W-G deploy-safety + contract tests |
| #678 | `nodata/eloquent-shannon-gfv6t9` | P13 confidential amounts: fuzz, stress, QA, security audit and bug-search fixes | conflicting-unique | finish-then-merge | W-L dormant privacy modules |
| #665 | `nodata/elegant-tesla-kpeojx` | W5: independent black-box payment-state verifier (interrupted payment, reload, reconciliat | docs-useful | owner-decision | OWNER DECISION: independent verifier harness + ~460k lines of run evidence |
| #653 | `claude/serene-hawking-kjd54q` | feat(light-indexer): optional reference service for the public /v1/logs announcement API | conflicting-unique | hold | OWNER OVERRIDE of D8b (2026-12-10): reopened, refreshed onto main and merged only with green CI; optional, unwired testnet package (ADR-0031). Closed head `2021b0b4` preserved |
| #643 | `nodata/gracious-pascal-vdb581` | metadata-hardening: complete and harden the standalone package | merge-ready | batch-merge | W-A metadata-hardening |
| #639 | `nodata/magical-volta-z6taog` | docs: repository housekeeping, README repairs and maintenance reports | docs-useful | finish-then-merge | W-H docs salvage (sources of #833) |
| #636 | `nodata/brave-meitner-974y9e` | [HOLD] F04 dashboard and containment changes — owner stop | owner-held | hold | HOLD: owner stop-work / explicit hold |
| #632 | `automation/20261124T2237Z/qa/disclosure-firefox-reflow` | test(wallet): recover reviewed Firefox reflow fixture from #613 | unfinished | salvage-into-new | W-K stacked-branch residue |
| #621 | `claude/nifty-bohr-5ra2ap-dormant-371` | [HELD: owner stop 2026-11-25] Land #371 dormant F04/F05/F10 module base on main | owner-held | hold | HOLD: owner stop-work / explicit hold |
| #614 | `integration/near-finished-20261124` | [HOLD] Complete near-finished fiat, countdown, POS and QR branches | stopped-feature | hold | HOLD: owner stop-work / explicit hold |
| #613 | `investigate/privacy-569-firefox-20261124` | test(privacy): complete native Firefox reflow repair | fully-superseded | close-superseded (closure refuted) | W-I network authorization |
| #609 | `resume/receipt-retention-tor-fixture-20261124` | test(hosting): finish timestamp-retention browser qualification | unfinished | hold | W-F Tor/native browser/lean exclusions |
| #602 | `finish/recurring-m4-qualification-20261124` | Finish recurring-state M4 native qualification | unfinished | hold | HOLD: F10 on stopped F04 |
| #592 | `codex/spec-03-fiat-price-feeds` | [HOLD] Complete spec 03 fiat quote validation and enforce feed qualification | owner-held | hold | HOLD: owner stop-work / explicit hold |
| #587 | `feature/287-receipt-timestamp-retention` | Complete local invoice and payment receipt timestamp retention | unfinished | hold | HOLD: vault v5 format |
| #559 | `feature/p08-local-history-coverage` | Distinguish missing local history from complete empty history (P08-A04) | near-complete | finish-then-merge | W-L dormant privacy modules |
| #558 | `qualification/p06-existing-role-inventory-20261123` | Map existing key operations to P06 roles for offline review | near-complete | finish-then-merge | W-L dormant privacy modules |
| #544 | `test/ghostpay-first-sign-after-sleep` | test(web): verify the first invoice signature after sleep | partially-superseded | salvage-into-new | W-K stacked-branch residue |
| #526 | `docs/ghostpay-live-census-20261123` | docs: refresh GhostPay branch and PR census | docs-obsolete | close-obsolete | CLOSED: verified superseded/obsolete; evidence comment on the PR |
| #492 | `dependabot/github_actions/actions-8158e918cd` | ci: bump the actions group across 1 directory with 3 updates | dependency-bump | batch-merge | OWNER DECISION: actions bump (upstream SHAs not verifiable from this session) |
| #471 | `audit/ghostpay-r41-semantic-backfill-20261122-1400Z` | fix(consolidation): R41–R55 source-pinned histories, ledger transition and retired-ref saf | docs-obsolete | close-obsolete | CLOSED: verified superseded/obsolete; evidence comment on the PR |
| #469 | `audit/ghostpay-r40-semantic-branch-dispositions-20261122` | docs(consolidation): R40 verify 44 donor dispositions, record scanner race | docs-obsolete | close-obsolete | CLOSED: verified superseded/obsolete; evidence comment on the PR |
| #468 | `automation/20261122-r11/audit/mythril-evidence-summary` | feat(audit): source-pinned, fail-closed Mythril artifact evidence summary | fully-superseded | close-superseded | CLOSED: verified superseded/obsolete; evidence comment on the PR |
| #466 | `audit/ghostpay-r39-uncapped-branch-triage-20261122` | feat(audit): uncapped Git-tree branch provenance scanner and R39 recovery ledger | docs-obsolete | close-obsolete | CLOSED: verified superseded/obsolete; evidence comment on the PR |
| #464 | `audit/ghostpay-r38-source-census-20261122` | docs(audit): R38 exhaustive branch and PR SHA census plus beta handoff | docs-obsolete | close-obsolete | CLOSED: verified superseded/obsolete; evidence comment on the PR |
| #459 | `audit/ghostpay-scheme2-completion-20261122` | docs(policy): source-pinned Scheme-2 completion and recovery-authority matrix | docs-useful | salvage-into-new | W-H docs salvage (sources of #833) |
| #457 | `docs/f05-receipt-assurance-coverage-20261122` | docs(f05): pin receipt-assurance coverage and completion gates | stopped-feature | hold | HOLD: F05 on #371 |
| #456 | `feature/f10-durable-cas-m4-20261122` | feat(f10): encrypted recurring snapshot CAS and safe reviewed reservation (M4, stacked dra | stopped-feature | hold | HOLD: F10 on #371 |
| #455 | `audit/ghostpay-fund-recovery-expiry-20261122-p0` | docs(audit): source-pin P0 fund recovery, expiry and refund safety gaps | docs-useful | salvage-into-new | W-H docs salvage (sources of #833) |
| #448 | `audit/ghostpay-r33-514-branch-pr-qualification-20261122` | docs(consolidation): R33 515-branch SHA audit, 206-PR inventory and CI handoff | docs-obsolete | close-obsolete | CLOSED: verified superseded/obsolete; evidence comment on the PR |
| #445 | `audit/ghostpay-r32-census-and-ci-gates-20261122` | docs(consolidation): R32 branch-head ledger, qualified wallet test and donor ancestry | partially-superseded | close-superseded | CLOSED: verified superseded/obsolete; evidence comment on the PR |
| #442 | `audit/ct-c-2-fee-event-forensics-20261121` | test(confidential): diagnose CT-C-2 fee-byte log collision | docs-useful | hold | W-G deploy-safety + contract tests |
| #438 | `audit/ghostpay-r30-504-reconciliation-20261122` | docs(consolidation): R30 504-branch/196-PR SHA census and security gate triage | docs-obsolete | close-obsolete | CLOSED: verified superseded/obsolete; evidence comment on the PR |
| #436 | `automation/20261122/tor-scan-saved-message-contract-r29` | test(tor): assert the actual localized scan-privacy save confirmation | partially-superseded | salvage-into-new | W-F Tor/native browser/lean exclusions |
| #428 | `audit/ghostpay-r24-494-ci-triage-20261121` | docs(consolidation): R24 495-branch census, qualified PR reviews and donor triage | docs-obsolete | close-obsolete | CLOSED: verified superseded/obsolete; evidence comment on the PR |
| #410 | `automation/20261121T1439Z/bug/qr-print-policy-boolean` | fix(web): preserve bearer QR warning for malformed protection flags | partially-superseded | salvage-into-new | W-F Tor/native browser/lean exclusions |
| #408 | `audit/ghostpay-r15-475-delta-20261121` | docs(consolidation): R15 475-branch delta, security-donor overlap and CI handoff | partially-superseded | close-superseded | CLOSED: verified superseded/obsolete; evidence comment on the PR |
| #403 | `audit/ghostpay-r13-capped-lineage-20261121` | docs(consolidation): classify capped branch ancestry and resume 470-head R13 census | partially-superseded | close-superseded | CLOSED: verified superseded/obsolete; evidence comment on the PR |
| #401 | `audit/ghostpay-r12-delta-20261121-0507` | docs(consolidation): R12 468-branch source-pinned delta and CI handoff | docs-obsolete | close-obsolete | CLOSED: verified superseded/obsolete; evidence comment on the PR |
| #396 | `feature/f10-reviewed-preparation-m3-20261121` | feat(f10): stage single-use reviewed invoice references (M3) | unfinished | owner-decision | OWNER DECISION: F10 M3 |
| #391 | `feature/f10-lifecycle-m2-20261121` | feat(f10): guarded recurring-plan lifecycle (M2, stacked draft) | unfinished | owner-decision | OWNER DECISION: F10 M2 |
| #386 | `fix/ghostpay-signer-pin-continue-20261121-r11` | test(web): require no actionable Continue after revoked signer pin | fully-superseded | close-obsolete (closure refuted) | W-K stacked-branch residue |
| #383 | `feature/ghostpay-invoice-timestamp-retention-20261121-5ceb` | Add explicit invoice registration-time cleanup without deleting records | near-complete | finish-then-merge | W-L dormant privacy modules |
| #382 | `repair/ghostpay-btc-lifecycle-20261121-5ceb` | Recover Bitcoin lifecycle consent and checked worker results | fully-superseded | close-superseded (closure refuted) | W-J misc security salvage |
| #381 | `automation/20261121T0900Z/qa/firefox-closed-details-reflow` | test(a11y): exclude closed disclosure geometry while preserving visible reflow checks | fully-superseded | close-superseded (closure refuted) | W-I network authorization |
| #380 | `integration/ghostpay-autonomous-ledger-20261121-5ceb` | Continue the authoritative consolidation ledger with verified source and CI evidence | docs-obsolete | owner-decision | OWNER DECISION: owner decision |
| #378 | `audit/ghostpay-main-447-census-20261121-r9` | docs(consolidation): R9 exhaustive 447-branch exact-current-main census and semantic hando | docs-obsolete | close-obsolete | CLOSED: verified superseded/obsolete; evidence comment on the PR |
| #373 | `qualify/ghostpay-native-browsers-20261121-5ceb` | ci: qualify recovery privacy flows in Firefox and WebKit | conflicting-unique | salvage-into-new | W-F Tor/native browser/lean exclusions |
| #372 | `integrate/ghostpay-recovery-privacy-20261121-5ceb` | fix: compose independent key recovery with privacy and custody guards | partially-superseded | close-superseded (closure refuted) | W-I network authorization |
| #371 | `consolidate/ghostpay-dormant-modules-1f782-20261121` | [HOLD] Consolidate dormant F04/F05/F10 modules and repair CI gates | owner-held | hold | HOLD: owner stop-work / explicit hold |
| #367 | `integration/ghostpay-idle-scan-candidate-20261121-fc3db` | Compose idle recovery, current-main fixes, scan deduplication and wallet regressions | fully-superseded | close-superseded (closure refuted) | W-F Tor/native browser/lean exclusions |
| #365 | `integrate/ghostpay-idle-main-scan-20261121-539818` | merge(web): consolidate idle backup and receipt work with main and Scan fixes | fully-superseded | close-superseded (closure refuted) | W-F Tor/native browser/lean exclusions |
| #363 | `integration/ghostpay-tor-qualified-20261121` | Qualify static Tor hosting with pinned identities and recovery checks | near-complete | finish-then-merge | W-F Tor/native browser/lean exclusions |
| #361 | `integrate/ghostpay-export-recovery-acceptance-20261121-539818` | test(recovery): recover application export interoperability coverage | partially-superseded | close-superseded | CLOSED: verified superseded/obsolete; evidence comment on the PR |
| #358 | `audit/ghostpay-complete-claim-reconciliation-20261120` | feat(coordination): reconcile captured GhostPay branches and claims | fully-superseded | close-superseded | CLOSED: verified superseded/obsolete; evidence comment on the PR |
| #356 | `repair/ghostpay-settings-import-expectations-20261121-539818` | test(settings): correct partial-import relayer URL expectations | fully-superseded | close-superseded (closure refuted) | W-F Tor/native browser/lean exclusions; W-J misc security salvage |
| #354 | `repair/ghostpay-privacy-browser-lifecycle-20261121-539818` | fix(web): restore privacy-safe focus after wallet disclosure | partially-superseded | salvage-into-new | W-K stacked-branch residue |
| #353 | `automation/20261121T0238Z/qa/settings-partial-import-drafts` | test(web): preserve unsaved settings drafts across partial imports (GP-BUG-04) | fully-superseded | close-superseded (closure refuted) | W-F Tor/native browser/lean exclusions |
| #352 | `test/ghostpay-wallet-attempt-reveal-after-reconnect-20261121` | test(devnet): enforce wallet journal concealment until renewed consent | fully-superseded | close-superseded (closure refuted) | W-F Tor/native browser/lean exclusions |
| #349 | `codex/ghostpay-autonomous-20261120-9a4ab6` | fix(web): validate saved Sweep journals with strict JSON | fully-superseded | close-superseded (closure refuted) | W-F Tor/native browser/lean exclusions |
| #348 | `test/ghostpay-privacy-fixtures-20261120-9a4ab6` | test(privacy): align wallet context and reviewed RPC inventory | fully-superseded | close-superseded (closure refuted) | W-I network authorization |
| #346 | `test/ghostpay-recovery-interoperability-20261120-9a4ab6` | test(web): verify payment exports with standalone recovery | fully-superseded | close-superseded (closure refuted) | W-F Tor/native browser/lean exclusions |
| #344 | `fix/ghostpay-request-file-async-20261120-r3` | Synchronize request-file passphrase test with real decryption completion | fully-superseded | close-superseded (closure refuted) | W-F Tor/native browser/lean exclusions |
| #343 | `docs/ghostpay-coordination-ledger-20261120` | docs(coordination): reconcile 423 branches and 123 PR claims | docs-obsolete | close-obsolete | CLOSED: verified superseded/obsolete; evidence comment on the PR |
| #341 | `automation/20261120T2234Z/bug/sweep-ledger-seven-testnets` | fix(privacy): retain sweep reuse warnings on all seven enabled EVM testnets (GP-BUG-06) | fully-superseded | close-superseded (closure refuted) | W-F Tor/native browser/lean exclusions |
| #336 | `fix/ghostpay-devnet-wallet-consent-20261120-r2` | Fix wallet disclosure steps in devnet acceptance journeys | fully-superseded | close-superseded | CLOSED: verified superseded/obsolete; evidence comment on the PR |
| #335 | `fix/ghostpay-receipt-archive-identity-20261120-r2` | fix(web): bind archive completion to the signed receipt | fully-superseded | close-superseded (closure refuted) | W-F Tor/native browser/lean exclusions |
| #333 | `fix/ghostpay-backup-preflight-20261120-r2` | fix(web): finish backup preflight and durable-write ownership | fully-superseded | close-superseded (closure refuted) | W-F Tor/native browser/lean exclusions |
| #327 | `feature/ghostpay-retention-focus-20261120` | Reconcile retention preferences when returning to a tab | fully-superseded | close-superseded | CLOSED: verified superseded/obsolete; evidence comment on the PR |
| #326 | `feature/ghostpay-retention-completion-20261120` | Add opt-in payment proof preview cleanup | fully-superseded | close-superseded (closure refuted) | W-J misc security salvage |
| #324 | `future/f10-private-recurring` | feat(f10): add bounded recurring-invoice previews | unfinished | hold | HOLD: F10 dormant |
| #323 | `future/f05-ghostproof` | feat(f05): add offline receipt assurance review | unfinished | owner-decision | OWNER DECISION: F05 GhostProof |
| #320 | `fix/ghostpay-tor-qualification-20261120` | Complete static Tor qualification inputs and exact origin assertions | conflicting-unique | finish-then-merge | W-F Tor/native browser/lean exclusions |
| #312 | `audit/bugcheck-core-latest-20261120` | docs: record core and latest-feature bugcheck audit | fully-superseded | close-superseded | CLOSED: verified superseded/obsolete; evidence comment on the PR |
| #309 | `audit/ghostpay-qa-stress-20261119` | docs(qa): read-only GhostPay QA, stress findings and repair handoff | fully-superseded | close-superseded | CLOSED: verified superseded/obsolete; evidence comment on the PR |
| #308 | `feat/ghostpay-tor-completion-20261119` | Complete static Tor hosting preparation and qualification gates | fully-superseded | close-superseded (closure refuted) | W-F Tor/native browser/lean exclusions |
| #307 | `integration/ghostpay-main-recovered-fixes-20261120` | Consolidate reviewed fixes and complete invoice, backup, print and Tor features | partially-superseded | close-superseded (closure refuted) | W-F Tor/native browser/lean exclusions |
| #304 | `evidence/ghostpay-completion-20261120` | docs: preserve verified recovery, artifacts and final worker handoffs | docs-obsolete | close-obsolete (closure refuted) | W-I network authorization |
| #303 | `fix/ghostpay-format-validation-20261120` | fix(web): qualify amount-parser runtime guards on consolidated source | fully-superseded | close-superseded | CLOSED: verified superseded/obsolete; evidence comment on the PR |
| #302 | `integration/ghostpay-completion-20261120` | fix: consolidate QR, receipt and Pages validation repairs | fully-superseded | close-superseded (closure refuted) | W-I network authorization |
| #300 | `feat/ghostpay-privacy-quick-hide-20261120` | feat(web): add one-way privacy quick-hide shortcut and button | partially-superseded | close-superseded (closure refuted) | W-I network authorization |
| #299 | `automation/20261120T0115Z/coordinator/cycle-checkpoint` | docs: checkpoint receipt repair, clipboard qualification and security gates | infra-obsolete | close-obsolete | CLOSED: verified superseded/obsolete; evidence comment on the PR |
| #298 | `automation/20261120T0115Z/worker/receipt-hash-validation` | fix(web): bind RPC receipts to the submitted transaction hash | fully-superseded | close-superseded (closure refuted) | W-J misc security salvage |
| #296 | `automation/20261120T0035Z/coordinator/cycle-checkpoint` | docs: preserve verified engineering cycle and consolidation evidence | infra-obsolete | close-obsolete (closure refuted) | W-J misc security salvage |
| #295 | `automation/20261120T0035Z/worker/qr-flag-coverage` | test(web): complete unverified QR and flag-combination coverage | partially-superseded | close-superseded (closure refuted) | W-I network authorization |
| #294 | `fix/ghostpay-qr-conflict-expiry-20261119-c374725a11b7` | fix(qr-exchange): preserve idle deadline after rejected conflicts | fully-superseded | close-superseded (closure refuted) | W-K stacked-branch residue |
| #292 | `fix/ghostpay-pages-integrity-gate-20261120` | Gate Pages artifact promotion and qualify adversarial security fixtures | partially-superseded | close-superseded (closure refuted) | W-I network authorization |
| #290 | `automation/20261120T003500Z/coordinator/qr-runtime-qualification` | fix(web): reject non-string QR classification keys before coercion | fully-superseded | close-superseded (closure refuted) | W-I network authorization |
| #278 | `release/ghostpay-beta-qualification-20261119` | GhostPay 1.0 Beta consolidation: recovery, authority, native fee review and qualification | conflicting-unique | close-superseded (closure refuted) | W-I network authorization |
| #275 | `repair/ghostpay-270-policy-fixture-20261119` | test(policy-scheme): repair mismatched-leaf Anvil fixture | fully-superseded | close-superseded (closure refuted) | W-I network authorization |
| #273 | `codex/ghostpay-consolidation-records-20261119` | Preserve complete consolidation records and recovered documentation history | partially-superseded | salvage-into-new | W-H docs salvage (sources of #833) |
| #270 | `codex/ghostpay-consolidation-followthrough-20261119` | Harden canonical arrays and skip unsupported scanner schemes | partially-superseded | salvage-into-new | W-K stacked-branch residue |
| #269 | `codex/ghostpay-private-checkpoint-browser-20261119` | fix(web): complete payment-key exports and consolidate private-scan repairs | partially-superseded | salvage-into-new | W-E privacy TM hardening |
| #264 | `integration/ghostpay-master-consolidation-20261118` | Consolidate reviewed recovery, privacy, scanning and custody safeguards | conflicting-unique | close-superseded (closure refuted) | W-I network authorization |
| #263 | `maintenance/ghostpay-branch-audit-20261119` | Record current branch audit, recovery evidence and consolidation checkpoint | docs-obsolete | close-obsolete | CLOSED: verified superseded/obsolete; evidence comment on the PR |
| #262 | `codex/ghostpay-feature-consolidation-20261119` | Consolidate GhostPay feature sources and close authority-boundary gaps | partially-superseded | close-superseded (closure refuted) | W-I network authorization |
| #261 | `automation/20261119T073600Z/coordinator/integration-lock` | feat(automation): coordinate GhostPay integration cycles and persist verified progress | infra-obsolete | close-obsolete (closure refuted) | W-J misc security salvage |
| #260 | `integration/ghostpay-recovery-reconciled-20261119` | Reconcile Spec 18 backup-byte validation and unload custody safeguards | partially-superseded | close-superseded (closure refuted) | W-K stacked-branch residue |
| #259 | `integration/ghostpay-docs-recovery-20261119` | Recover historical documentation and reconcile current Pages guidance | partially-superseded | salvage-into-new | W-H docs salvage (sources of #833) |
| #256 | `integration/ghostpay-idle-session-completion-20261119` | Consolidate sleep-aware session locking and checkpoint revocation | fully-superseded | close-superseded | CLOSED: verified superseded/obsolete; evidence comment on the PR |
| #255 | `integration/ghostpay-mythril-security-closure-20261118` | Close Mythril evidence gaps and bind Factory freeze-risk acknowledgments | conflicting-unique | finish-then-merge | W-G deploy-safety + contract tests |
| #254 | `chatgpt/btc-spentness-private-scan-20261118` | Spec 12: complete Bitcoin spentness evidence and private scan consent | partially-superseded | salvage-into-new | W-K stacked-branch residue |
| #253 | `repair/ghostpay-pr-87-20261119` | fix(net-harness): reject decoded SOCKS chunks in major dependency candidate | partially-superseded | close-superseded | CLOSED: verified superseded/obsolete; evidence comment on the PR |
| #251 | `codex/network-isolation-complete-20261119` | feat(privacy): enforce browser network authorization and cancellation | partially-superseded | close-superseded (closure refuted) | W-I network authorization |
| #249 | `chatgpt/ghostpay-tm-hardening-20261118` | Close TM privacy consent, CSP and scan scheduling gaps | conflicting-unique | salvage-into-new | W-E privacy TM hardening |
| #248 | `chatgpt/ghostpay-private-scan-completion-20261119` | Complete private seller scan checkpoints and durable discovery | conflicting-unique | finish-then-merge | W-D core consolidation #818 |
| #246 | `chatgpt/ghostpay-remaining-work-20261119` | Complete remaining GhostPay fixes and reviewed completion ledger | unfinished | hold | W-K stacked-branch residue |
| #243 | `chatgpt/ghostpay-pinned-signer-completion-20261119` | feat(web): complete selected invoice signer pin validation | conflicting-unique | salvage-into-new | W-E privacy TM hardening |
| #240 | `chatgpt/spec18-recovery-completion-20261118` | Complete Spec 18 backup verification and independent recovery safeguards | fully-superseded | close-superseded | CLOSED: verified superseded/obsolete; evidence comment on the PR |
| #239 | `chatgpt/spec18-recovery-reviewed-20261118-a264` | Complete Spec 18 backup verification and independent recovery safeguards | fully-superseded | close-superseded (closure refuted) | W-F Tor/native browser/lean exclusions |
| #238 | `integration/ghostpay-pages-completion-20261118` | Consolidate Pages beta security, privacy, and recovery | partially-superseded | salvage-into-new | W-E privacy TM hardening |
| #233 | `chatgpt/ghostpay-privacy-browser-fixtures-20261118` | test(e2e): honor encrypted invoices, minimized receipts and balance consent | conflicting-unique | salvage-into-new | W-E privacy TM hardening |
| #232 | `chatgpt/ghostpay-beta-consolidation-20261118` | docs: preserve beta execution results, source pins and remaining gates | partially-superseded | salvage-into-new | W-H docs salvage (sources of #833) |
| #230 | `chatgpt/ghostpay-sweep-ledger-memory-20261118` | fix(privacy): remove plaintext sweep history and retain session-only warnings | conflicting-unique | salvage-into-new | W-E privacy TM hardening |
| #229 | `chatgpt/ghostpay-recovery-review-20261118` | fix(recovery): bind import consent to the selected export and disclose key boundaries | fully-superseded | close-superseded | CLOSED: verified superseded/obsolete; evidence comment on the PR |
| #228 | `chatgpt/ghostpay-own-node-guard-20261118` | fix(privacy): enforce own-node selection on cached RPC clients | conflicting-unique | salvage-into-new | W-E privacy TM hardening |
| #226 | `chatgpt/ghostpay-sonar-review-20261118` | fix(audit): contain static helper symlinks and malformed requests | near-complete | finish-then-merge | W-F Tor/native browser/lean exclusions |
| #225 | `chatgpt/ghostpay-mythril-checker-failclosed-20261118` | fix(security): reject analyzer process failures in proposed Mythril checker | partially-superseded | salvage-into-new | W-F Tor/native browser/lean exclusions |
| #224 | `nodata/jolly-rubin-u4zd45` | SonarCloud triage of all 107 findings + static-server/bidi/download hardening; D03 (AUD24- | fully-superseded | close-superseded | CLOSED: verified superseded/obsolete; evidence comment on the PR |
| #223 | `nodata/doc-sweep-20261118` | docs: sync docs with current code (2026-11-18) | partially-superseded | salvage-into-new | W-H docs salvage (sources of #833) |
| #222 | `privacy/hardening-recommendations` | privacy: implement threat-model recommendations TM1-TM15 | conflicting-unique | salvage-into-new | W-E privacy TM hardening |
| #221 | `nodata/wizardly-allen-qwol6u` | docs: record post-consolidation PR retirement and the branch-protection owner script | partially-superseded | salvage-into-new | W-H docs salvage (sources of #833) |
| #218 | `claude/exciting-brown-7v69cr` | Restore fixes dropped by merge 84c2c185 that main still lacks: CLI, sweep destination, quo | partially-superseded | salvage-into-new | W-J misc security salvage |
| #217 | `claude/ghostpay-consolidation-9xhtxg-feeguard` | DeployPolicy: refuse fee-charging factories without a token-specific freeze acknowledgemen | near-complete | finish-then-merge | W-G deploy-safety + contract tests |
| #215 | `chatgpt/zero-codex/docs-postmerge-wiki-20261118` | docs(wiki): Pages user/developer guides and maintenance through rotation 207 | partially-superseded | salvage-into-new | W-H docs salvage (sources of #833) |
| #212 | `claude/ghostpay-consolidation-9xhtxg-security` | CI/supply-chain owner packet, Dependabot composite-action scanning, unwired Mythril dispos | near-complete | batch-merge | W-F Tor/native browser/lean exclusions |
| #211 | `nodata/wonderful-darwin-kd1h22` | Completion run 2026-11-18 (gap-fill): claims + integration | partially-superseded | close-superseded (closure refuted) | W-J misc security salvage |
| #209 | `claude/ghostpay-completion-audit-ot5jjm` | Completion run 2026-11-18: claims + integration | conflicting-unique | salvage-into-new | W-E privacy TM hardening |
| #205 | `nodata/zealous-hopper-lr0nxe` | docs(audit): post-consolidation audit and feature-completion execution package (2026-11-18 | partially-superseded | salvage-into-new | W-H docs salvage (sources of #833) |
| #160 | `chatgpt/pages-release-gate-audit-20261114` | docs(pages): source-pinned integration and release-gate inventory | docs-obsolete | close-obsolete | CLOSED: verified superseded/obsolete; evidence comment on the PR |
| #153 | `chatgpt/zero-codex/pages-owner-ci-handoff-20261114` | docs(handoff): rotation 173 Pages #198 exact-head GREEN qualification | fully-superseded | close-superseded | CLOSED: verified superseded/obsolete; evidence comment on the PR |
| #140 | `chatgpt/zero-codex/docs-pages-scope-20261112` | docs(pages): static Pages CI gates, User/Developer Wiki and maintenance ledger | docs-obsolete | close-obsolete | CLOSED: verified superseded/obsolete; evidence comment on the PR |
| #139 | `chatgpt/zero-codex/audit-pages-release-20261112` | docs(audit): randomized read-only Pages audit ledger (rotation 179) | fully-superseded | close-superseded | CLOSED: verified superseded/obsolete; evidence comment on the PR |
| #87 | `dependabot/npm_and_yarn/npm-major-1ddf9439d6` | deps: bump the npm-major group across 1 directory with 11 updates | dependency-bump | hold | OWNER DECISION: dependency bump |
| #82 | `codex/setup-autonomous-agent-20261104` | Configure OpenAI autonomous development workflow and prompts | infra-obsolete | close-obsolete | CLOSED: verified superseded/obsolete; evidence comment on the PR |
| #52 | `automation/ghostpay-parallel-four-agents-20261103` | ci: add four parallel API-funded GhostPay QA agents with guarded integration | infra-obsolete | close-obsolete | CLOSED: verified superseded/obsolete; evidence comment on the PR |
| #51 | `automation/ghostpay-recurrent-backlog-20261103` | ci: continue GhostPay API-funded backlog development twice daily | infra-obsolete | close-obsolete | CLOSED: verified superseded/obsolete; evidence comment on the PR |

## Status updates (2026-12-03, 06:45 UTC)

Lead reviews use three independent AI lenses (security, correctness, scope) with adversarial verification of every
blocking or medium finding. They are not a professional audit.

| PR | Head | State |
|---|---|---|
| #834 | `7078fe74` | Changes requested (W-G): Pay/Sweep private-path gate has no test, Pay re-check uses one RPC, runbook warning dropped; 8 low |
| #835 | `f6786ab6` | Fixes verified; batch 3. Native browser lane split to #843 |
| #843 | `1603a6a5` | HOLD: Firefox crashes in CI (#613); not merged until green on its exact head, no quarantine |
| #836 | `d0cb8e92` | Fix push for a verified fail-open (a refused Settings save could persist a session-only RPC URL); independent verification running |
| #837 | `c3e113c8` | Fixes verified; batch 3 |
| #838 | `488d34b9` | Fixes verified (redirect test now fails without the guard); batch 3 |
| #839 | `89c7bff9` | Fixes verified; batch 3 |
| #840 | `1e6c17e0` | OWNER DECISION: carries #383 (vault v4 timestamp cleanup, deferred by the owner on 2026-11-26, spec 19) and #558/#559 (tracker row 6: do not merge). The P13 (#678) part moves to a separate PR |
| #841 | `c403db93` | Review running; W-M holds a local premerge of #832 |
| #842 | `92dc37f8`, `c8076fbe` | Changes requested (W-C): ERC-20 devnet spec clicks a removed button; Review sends the one-time-address-to-destination link to the RPC before consent without disclosure; session-lock regression test lost; tag-object action pin; CI cost |
| #813 | `a3f44296` | Review running |
| #816 | `5111ca62` | Fix push (6 items, includes #832); independent verification running. Owner gates stay open: ceremony, GPL worker bundling, audit, KDF parameters, duplicate records, real-proof vehicle |
| #818 | `47f04a2a` | Review running. Owner items: replay-lookup hiding design, legacy private-scan history purge (v1–v4), LATE-M1 #821/#822. Real Firefox/Tor private-mode run not done |
| #831 | `ddc405c1` | Pre-mount hardening L1/L2/I4 pushed by the P12 owner session; review running; merges after #832 |

Backlog without an owner (needs code absent on main): bulk-evidence tests (`scanPrivacy.bulkEvidence`,
`scanClient.bulkEvidence`, `payments.bulkCancellation`) with `scan-source/padded.ts`, a new privacy capability that needs an
owner/scope decision; the stealth-export e2e case "wipe keys while the master KDF runs"; `e2e/wallet-token-disclosure.spec.ts`.

Main bug fixed by #836: `createWindowedScanClient` allocated its window list without a bound (out of memory on a
`MAX_SAFE_INTEGER` range) and could not be cancelled. Other bugs found on main: [BUG_HUNT_20261203.md](BUG_HUNT_20261203.md).

## Owner override: #653 (2026-12-10)

D8b archived #653 (closed 2026-12-10, head `2021b0b4c72ea8a16b6c14bd21a03d27ee82b5df`). The owner then approved reopening and
merging it, in the session that built it: "continue. i approve. merge when done/green", confirmed as "override: reopen +
merge". The package stays optional, unaudited, testnet-only and unwired: no app import, no default endpoint, no deployment.
The HOLD total above predates this override.

