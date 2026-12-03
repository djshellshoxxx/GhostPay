# GhostPay owner decisions — full brief (2026-12-03)

Source: 11 research agents + 1 critic, primary sources (repo, PRs, STOP_WORK, ADRs). AI research, not an audit. The lead's corrections from the critic pass are at the END and override the text above them.


## G1: stopped-product holds (#371 #621 #636 #614 #592 #602 #457 #456 #396 #391 #324 #323)

### D-G1a — Merchant dashboard (F04, #636): did you approve a 2026-11-26 exception to merge it switched off?
PRs: #636

#636 is a finished merchant dashboard: a sales overview with per-asset totals, filters and a payment-history CSV export. Your 2026-11-25 stop order froze F04 through v1.0, and the archive pass closed this PR that day. On 2026-11-26 an agent reopened it and, on its own branch (commit cc96fe1c), edited AGENTS.md and STOP_WORK to say you had approved merging it 'dormant', meaning the code is in the app but stays off unless a build sets VITE_MERCHANT_DASHBOARD=1. That approval never reached main. Three later reviews (two on 11-26, one on 11-28) refused to act on it because none of them could confirm it came from you.

**Why it's yours:** Only you can confirm or deny a decision that is recorded as yours. The claimed exception exists only on the feature branch, and the stop-work rules say a branch-local exception is not authorization.

**Options:**
- **No exception: keep F04 stopped and close #636 as archived** — The lead posts an evidence comment recording head b05addc2 and the frozen archive ref archive/owner-stop-20261125/nodata/brave-meitner-974y9e (57505cb2), puts [ARCHIVED] in the title (the same convention as the 17 PRs archived on 11-25, which carry no labels), and closes the PR. The comment says the branch's AGENTS.md and STOP_WORK edits are not owner decisions. The branch and all its history are kept. Nothing is merged and no CI runs.
- **Yes, I approved it: merge F04 dormant (off by default, never in the Pages app)** — First the exception has to be written on main in AGENTS.md and STOP_WORK, by you or by the lead on your written instruction. Then the lead reviews and qualifies the PR: 49 files and +4,676 lines, including changes to App.tsx, state.tsx, vite.config.ts and release-build.sh. It also adds a new 'merchant-dashboard-flag' CI job that installs Playwright and runs for up to 30 minutes on every code PR. F04 stays excluded from beta and v1.0.
- **Keep it open on hold (status quo)** — Nothing changes. The PR drifts further from main and agents keep re-reviewing it in each pass. It already has three hold comments.

**Recommendation:** Confirm there was no exception, and close #636 as archived with its branch preserved.

**Why:** The binding directive defers F04 through v1.0. Restarting it needs a new explicit owner instruction that names the product, the user benefit, the milestone and the release scope. Merging switched-off code gives the beta nothing, adds about 4.7k lines to maintain and adds a permanent extra CI job while CI capacity is already tight. The work is not lost: the branch is only 3 commits behind main today, so a restart after v1.0 can resume from the preserved head.

**Risk:** Low. If you did approve it, closing goes against your wish until you reopen it, and a later restart costs more the longer the branch drifts. Choosing 'Yes' carries the risk that dormant dashboard code gets exposed by accident. Main's stopped-product release guard (apps/web/scripts/stoppedProducts.mjs) would mitigate that, but it would need re-checking against the new opt-in flag.

**Effort after decision:** Close: 1 round, about 0.5 agent hour of GitHub bookkeeping, no CI, no outside people. Merge dormant: 2–3 review and fix rounds (about 4–8 agent hours), at least 2 full CI runs, then the extra CI job on every later code PR. No outside people are required, but no human has ever reviewed F04.

**Unverified:** Whether you made the 2026-11-26 decision; main has no record of it; Whether hosted CI passes on the current head b05addc2. The last all-green run recorded in the PR body was on 57505cb2; Whether #636's containment pieces (merchant-dashboard-disabled.spec.ts and the scan-bundle.mjs F04 check) add anything beyond main's #715 guards. The 11-28 review found no standalone containment repair was needed

### D-G1b — Close the remaining stopped-product holds (#614, #592, #371, #621) as archived
PRs: #614, #592, #371, #621

On 2026-11-25 these four were left open but held because each mixes a stopped product with other work, and the rule was to keep them until the useful parts were separated. That has now either happened or no longer makes sense. #614's code is already on main: the fiat-rounding bound, the countdown fix, the POS fixes and the QR camera work all merged on 2026-11-24, so only three documentation files remain. #592 is reference-rate fiat checkout plus relayer price feeds, which the freeze manifest puts under the fiat stop ('non-beta live fiat-priced checkout'). It is 1,664 commits behind main and has conflicts. #371 and #621 bundle the stopped dashboard (F04) with copies of the F05 and F10 code, which still live in their own PRs #323 and #324, plus a small isolation test. Every exact head already has a frozen archive branch, so closing them loses nothing.

**Why it's yours:** STOP_WORK_20261125.md names #371, #621, #614 and #592 as 'open but explicitly held'. Changing their status changes an owner record, so agents may not do it on their own.

**Options:**
- **Close all four as archived** — For each PR the lead posts an evidence comment: the exact head SHA, the archive/owner-stop-20261125/ ref, why nothing is lost, and for #614 the main merge commits that already carry its code. The lead then adds [ARCHIVED] to the title and closes it. No branch is deleted. #371's branch stays, so #391, which is built on it, is unaffected. The 'four held PRs' paragraph in STOP_WORK gets a one-line update.
- **Close #614 and #592 now, and keep #371/#621 until the F05/F10 decision (D-G1c)** — Same treatment for two PRs. The F04/F05/F10 bundle waits for D-G1c.
- **Keep all four open on hold** — Status quo. They keep showing up in every PR census and consolidation pass, and they have been re-triaged repeatedly since 11-21.

**Recommendation:** Close all four as archived, with branches and archive refs preserved.

**Why:** None of them holds unique code that the beta needs. #614's code is on main. #592 is frozen fiat-checkout scope, and main keeps fiat-priced invoices disabled (ADR-0012; the lean Pay page rejects fiat-quoted invoices). The F05/F10 parts of #371/#621 exist in #323/#324, and those branches are 1,693 and 809 commits behind, so any revival would be a rebuild anyway. Main already has a fail-closed stopped-product release guard that covers future-only modules.

**Risk:** Low, because every exact head is preserved under archive/owner-stop-20261125/. One small leftover: the 176-line source-level future-module-isolation test in #371/#621 is not on main. If you want it, it would come back as a separate small containment PR.

**Effort after decision:** 1 round, about 1 agent hour of GitHub bookkeeping plus a one-line update to STOP_WORK and the ledger. No CI, no outside people.

**Unverified:** Whether #592 holds any shared-core fix missing from main. Its file list suggests not, but no line-by-line review was done; Whether the 176-line future-module-isolation test adds coverage beyond main's emitted-artifact guard

### D-G1c — F05 GhostProof receipt assurance and F10 recurring invoices: defer beyond beta, or restart?
PRs: #323, #457, #324, #391, #396, #456, #602

F05 (GhostProof) is an offline checker that tells someone exactly what a payment receipt proves (the signature is valid, who signed it, which invoice it binds to) and what it does not prove (that the payment settled on-chain). F10 is recurring invoices: a local schedule that prepares the next invoice of a subscription-like plan, with pause, resume and cancel and an encrypted store. Neither is on your list of ten stopped products, so the stop order does not settle them. Both are 'FUTURE ONLY' catalog proposals that the repo says need a new explicit owner instruction before any work, and AGENTS.md forbids starting subscription programs in this beta. All seven PRs are drafts that never reached main and are not connected to any screen. They are 1,693–1,779 commits behind main, and the feature matrix put them at only about 25% (F05) and 35% (F10) done, so they are not 'near-finished' privacy work.

**Why it's yours:** The freeze manifest says F05/F10 are kept 'for separate triage'. The future catalog (docs/future/privacy-first/README.md, rule 7) needs a new owner instruction before work starts. The P12 handoff lists 'Owner decision: whether F05 should consume this provider' as its first next action. The ledger never says in writing why #391, #396 and #323 are marked OWNER DECISION while #324, #456, #457 and #602 are marked HOLD. The split seems to follow branch stacking, since PRs on #371's F04-containing branch got HOLD and #391/#396 sit on that same branch, rather than any real difference. All seven depend on this one question.

**Options:**
- **Defer both beyond beta and close all seven as archived** — The lead closes #323, #457, #324, #391, #396, #456 and #602 with evidence comments and [ARCHIVED] titles, keeping every branch and handoff doc. You add one line to STOP_WORK or the future catalog saying F05/F10 are deferred beyond beta. The P12 dormant verifier still lands through #832 as planned, and any later GhostProof is rebuilt on top of it.
- **Defer F10 now; keep F05 (#323, #457) on hold until P12 lands, then decide** — F10's five PRs close. #323 and #457 stay open and come back to you after #831 merges through #832.
- **Restart F05 only, as a switched-off module built on P12 (F10 closed)** — This needs your written restart instruction naming the benefit, milestone and release scope. Then comes a new PR rebuilt on current main (not the old branch) that uses the P12 provider, with no UI, held back by main's future-only release guard.
- **Restart both as switched-off modules** — Rebase and requalify F10 M1–M4 (#324, then #391, #396, #456 and #602) and F05 (#323) on current main, and land them dormant. This also needs a restart instruction, and it conflicts with the AGENTS.md rule against starting subscription programs in this beta.

**Recommendation:** Defer both beyond beta and close all seven as archived, with branches preserved.

**Why:** Neither feature is needed for the privacy-payment and recovery beta, and F10 is exactly the kind of subscription program the beta forbids. The shared-core protections next to F05 are already on main or on their way: receipt signing and verification in packages/ux-receipts, the ReceiptPanel archive, and the selective-disclosure verifier arriving with P12. Closing F05 therefore removes no protected privacy mechanism. Both code bases are so far behind main that a restart would be a rebuild, so keeping drafts open adds review noise without saving work.

**Risk:** Low, because branches and their design and handoff docs remain. The missed opportunity is that a future GhostProof would start from P12 rather than from #323's tested first-milestone code.

**Effort after decision:** Defer: 1 round, about 1 agent hour, no CI. Restart F05 dormant: about 3–5 rounds (8–15 agent hours) with full CI, and only after P12 merges. Restart both: about 8–12 rounds (20–40 agent hours), several full CI runs, and an independent (ideally human) security review of the F10 encrypted vault before it could ever ship.

**Unverified:** Why the ledger labelled #391/#396/#323 OWNER DECISION and the other four HOLD; no written rationale was found in the ledger or in owner_items.tsv; Current hosted CI status of any of the seven heads. #456's last recorded CI failed on a test-only TypeScript error that #602 says it fixes, but #602's exact-head CI is not recorded; Whether #831 (P12) has merged yet; the ledger lists it as merging after #832


## G2: dormant privacy modules P04 (#829) and P06 (#830, #558 inside #840)

### D2a — Rule for finished-but-switched-off privacy packages: may they be merged into main while staying off?
PRs: #829, #830, #831, #832

Three privacy building blocks were built as stand-alone packages that no app screen uses: P04 (stricter encrypted-invoice handling), P06 (hand out only the key a job needs) and P12 (selective-disclosure proofs). The question is whether such dormant code may be stored in main while staying switched off, or must wait in draft PRs until you approve the full feature. Right now the lead treats them differently. P12 is inside integration PR #832, although its own description says 'Experimental, dormant, not for merge'. P04 and P06 are parked ('Not included: #829 (P04 HOLD), #830 (P06 keystore review pending)').

**Why it's yours:** The module catalog marks P04 and P06 as `implementation_authorized: false`. The architecture specs (5b, 5f and others) say promotion needs an 'explicit owner decision'. The session that built P06 recorded that your prompt allowed 'isolated P06 development only: no production activation, contract, deployment, main integration or release'. Agents cannot give themselves permission to merge future modules.

**Options:**
- **1. Allow dormant merges under fixed conditions** — A package may land on main when all of these hold: no app imports it (the lean-core-reachability and release-exclusions tests pass); hosted CI is green on the exact head; at least one independent review has no open blocking or medium findings; and the docs say 'dormant, not activated, not audited'. Wiring a package into the app still needs the full promotion gate: ADR, independent security review, current CI and separate release authorization. P12 stays in #832, and P04 and P06 can follow.
- **2. No dormant merges: future modules stay in drafts until launch approval** — P12 must come out of #832. That means rebuilding #832 and waiting for a new full CI run, which delays the repair of main CI (#827 is inside #832). P04 and P06 stay as drafts that drift from main and need rebasing later.
- **3. Decide each module separately** — Each module comes back to you for its own decision. This is slower and keeps the P12/P04/P06 inconsistency until each one is decided.

**Recommendation:** Option 1: allow dormant merges under the stated conditions and keep the promotion gate for activation.

**Why:** Merging code that stays off changes nothing users see, and existing tests prove the app cannot reach these packages. It preserves privacy work and keeps it tested against current main, which the stop-work order asks for. It also avoids reopening #832, the critical path for repairing main CI. The real safety gate stays at activation, which is where the risk is.

**Risk:** Someone could mistake merged code for a supported feature, or a later agent could wire it in without approval. The dormancy tests, the README and handoff wording, and the unchanged promotion gate reduce this risk. Each new workspace adds test time to every full CI run (exact cost unverified).

**Effort after decision:** Option 1: about 0.5 hour of agent time to record the rule as a ledger line and an optional ADR-LOG entry. No extra CI and no external people. Option 2: one rebuild round of #832 (1 to 2 hours) plus a new full hosted CI run on its exact head, delaying batches 1 and 2.

**Unverified:** Whether you explicitly approved putting P12 into #832 (no repo record found); How much CI time each additional dormant workspace adds

### D2b — P04 #829: lift the HOLD? (dormant encrypted, authenticated offline-invoice provider)
PRs: #829

Encrypted invoices already work in the app today through packages/invoice-schema. P04 adds no new cryptography or link format. It is a stricter 'front door' around that existing code: it refuses private notes in unencrypted links, needs a one-time permission before export, discards late results after lock, and fails closed on fiat-quoted or unusual invoices. It is not connected to any screen. 301 of 301 tests pass, coverage is 97.71/96.6/100/99.34, and Chromium passes. Firefox, WebKit and real devices were not tested (BLOCKED), and its requirements matrix shows 18 verified, 14 partial, 1 blocked, 1 missing and 1 pending.

**Why it's yours:** The HOLD was set when the PR was created on 2026-12-03 at 02:10 UTC under account djshellshoxxx by the Claude Code P04 session (session link in the PR body). The title says [HOLD], and the body banner reads: '[HOLD — EXPERIMENTAL, DO NOT MERGE] ... Merging needs an explicit owner decision (5f promotion gate: ADR, independent security review, separate release)'. The same session's comment at 02:12 UTC says 'This PR stays on HOLD and is not merged either way'. The gate comes from the 5f architecture spec, and requirement 5f-17 ('owner decision, ADR, independent security review, current CI, release authorization') is still 'pending'. The module handoff says the next step is 'a further independent review of 14cc9387 (different reviewer)' and 'Do not activate, wire into apps/web or merge'. Only you can lift it. Whether you personally asked for the HOLD is unverified: unlike P06, the P04 claim does not quote your prompt.

**Options:**
- **1. Keep the HOLD** — No work. The code stays preserved in the draft PR but drifts from main and will need rebasing later. CI is currently red on an inherited #828 base failure that #827/#832 fixes.
- **2. Lift the HOLD for a dormant merge only (needs D2a option 1)** — Steps: one more independent review of 14cc9387 by a different reviewer, as the handoff asks; fix what it finds; rebase onto main after #832 (expected conflicts in ACTIVE_WORK.md, package-lock.json, PACKAGE_MAP.md and THIRD_PARTY.md); hosted CI green on the exact head; remove [HOLD] from the title. Requirement 5f-17 stays open for activation. The code is preserved on main and stays off.
- **3. Full promotion: wire P04 into the Create and Pay screens** — Needs an ADR, an independent human security review (external), Firefox, WebKit and physical-device runs, a different-origin and Tor check (blocked here), a before/after adversary test (missing) and release authorization. That is weeks of work with outside people, and it does not fit the current pre-beta focus.
- **4. Close the PR as research and keep the branch** — Lowest upkeep. The work becomes less visible and goes stale against main.

**Recommendation:** Option 2: lift the HOLD for a dormant merge only, scheduled last, after #832 and batch 3 land.

**Why:** Encrypted invoices are explicitly protected shared core, and P04 changes no format, cryptography, app code or dependency outside existing packages. Tests and the reachability check show the package is isolated. The HOLD's own condition is about promotion; a dormant merge keeps that gate intact. Scheduling it last keeps it off the CI critical path.

**Risk:** A flaw in the wrapper would reach main, but nobody can reach it in the app. The AI reviews are not a professional audit. The 14 'partial' requirements must stay labelled partial and must not be read as done. P04 still uses local stand-ins for P06 and P11 (HANDOFF open item 3), so a later change should switch it to the real P06 if D2c merges. The rebase could surface conflicts if #832 changes shared files (unverified beyond the four files listed).

**Effort after decision:** About 2 fix rounds, roughly 3 to 5 hours of agent work: 1 independent review, 1 fix and rebase round, then hosted CI on the exact head. No external people for a dormant merge. Option 3 would add an outside human reviewer and multi-browser and device testing (weeks).

**Unverified:** Whether you personally asked for the HOLD, or the P04 session added it on its own reading of the 5f gate; Whether the title was ever renamed after creation (the issue events endpoint was not read); Current exact-head CI status of #829 (mergeable_state is 'unstable'; the PR attributes this to the #828 base failure)

### D2c — P06 #830: what the 'keystore review' decision is, and whether to merge the dormant key-role package
PRs: #830

Today, whenever the app needs a secret key (to sign an invoice, check an incoming payment or sweep funds), it unlocks all three keys at once: spending, viewing and invoice-signing. In the PR's words, 'withSessionSecrets still lends all three secrets'. P06 is a stand-alone package that hands out only the one key a job needs. Spending keys are single-use and expire within 60 seconds, and results that arrive after lock are thrown away. It is not connected to the app: 201 tests pass, coverage is 98.46%, Chromium passes, and three AI reviews ran (not an audit). The 'keystore review' in the ledger is the PR's own unchecked step, 'Session/keystore owner review before any integration work': someone responsible for the app's key and session code (apps/web/src/lib/session.ts) must review it before it is wired in. No separate keystore owner is named in the repo (unverified), so in practice you decide who reviews it and when.

**Why it's yours:** The P06 session recorded that your prompt allowed 'isolated P06 development only: no production activation, contract, deployment, main integration or release'. Merging into main, even dormant, therefore needs your word, although the ledger's automated classifier rated it 'merge-ready | batch-merge'. The integration document also lists four open owner decisions: new signing domain labels, grant durations beyond the 60-second spend cap (the package caps other roles at 15 minutes), whether view-only delegation is ever offered, and definitions of the reserved roles. None of these is needed for a dormant merge.

**Options:**
- **1. Merge as a dormant package now; require the keystore review only before wiring into the app (needs D2a option 1)** — Steps: rebase after #832; regenerate the generated THIRD_PARTY.md workspace table, which has no key-roles row on b449b9b8 (no CI check enforces it); hosted CI green on the exact head. The app is unchanged and still lends all three keys. Integration stays a separate later decision.
- **2. Merge dormant and also authorize integration step 1 now** — Adds withSessionRoleSecrets to session.ts and moves invoice signing to role-limited handles, so invoice signing would no longer see spending or viewing keys. This is a real privacy gain, but it changes core key-handling code in the middle of pre-beta consolidation. It needs 3 to 5 rounds, browser e2e tests and preferably a human reviewer.
- **3. Keep it a draft until a human keystore reviewer is available** — No work now. The code drifts, and P04 keeps using its local P06 stand-in.
- **4. Close it as research and keep the branch** — Lowest upkeep. Protected key-separation work stays outside main.

**Recommendation:** Option 1: merge P06 dormant now and require the keystore/session review only before integration. Schedule integration step 1 as a separate core-privacy task after consolidation, with a human reviewer if you can arrange one. Defer the four open integration decisions.

**Why:** Spending/viewing key separation is explicitly protected shared core in AGENTS.md. The package changes no app code, persisted format, key derivation, signing domain or release gate, and it is the most finished of the three modules. The risky part is wiring it into session.ts, and that is exactly where the review gate stays.

**Risk:** A dormant merge is low risk. Known limits stay open and must not be glossed over: finding P06-F1 (the viewing key also encrypts local drafts, scan cursors and the reconciliation vault, so any view-only delegation needs a P05 re-key migration first), no key generation or rotation (A01 partial), and no memory-erasure guarantee. Spend operations sign nothing yet.

**Effort after decision:** Option 1: 1 round, roughly 1 to 2 hours of agent work (rebase, regenerate the THIRD_PARTY table, CI); hosted CI is required and no external people are needed. Option 2 would add 3 to 5 rounds (about 8 to 15 hours), full CI plus browser e2e, and a human reviewer is advised.

**Unverified:** Whether any person other than you is designated as session/keystore owner; Current exact-head CI status of #830 (mergeable_state is 'unstable'; the PR comment attributes the failures to the #828 bundle-scan base failure)

### D2d — #558 P06 existing-role inventory (now carried in #840): fold into P06, retire, or merge?
PRs: #558, #840

#558 is a list of about 30 lines plus tests in the web app's code. It labels six existing key operations as 'view', 'spend' or 'invoice-sign'. Nothing calls it and it grants no permission. It was built on the old P06 spec branch, not main. A salvage session copied it into #840, a 'do not merge' owner-decision bundle that also carries the vault v4 timestamp cleanup (#383) and the P08 coverage classifier (#559). Those two items are separate decisions; this one covers only the #558 part. #830 overlaps it: #830 uses the same role names and its COMPATIBILITY.md maps four of the six operations, so only the two scheme-2 operations (checkScheme2Announcement, deriveScheme2OwnerKey) are unique to #558.

**Why it's yours:** #840 says the Feature Completion Tracker 'marks both as dormant future modules ("do not merge"), and an owner question is still open', and the ledger cites 'tracker row 6: do not merge'. That tracker is yours and lives outside the repo. Closing or merging something it lists needs your OK.

**Options:**
- **1. Fold into P06, then retire #558** — Before #830 merges, add #558's remaining unique information (the two scheme-2 entries, and optionally its compile-time check that the operation names still exist) to #830's COMPATIBILITY.md or a key-roles test. Remove apps/web/src/lib/keyRoleInventory* from #840. Close #558 with an evidence comment and keep its branch. No unused code is added to the app workspace.
- **2. Retire #558 as superseded by #830 without porting** — Simplest option, but the scheme-2 rows and the compile-time drift check are dropped from main (they remain on the preserved branch).
- **3. Merge it through #840 into apps/web** — Puts unused code in the app workspace, contradicts the tracker's 'do not merge', and ties #558 to #840's unrelated vault-format decision.
- **4. Keep it on hold together with #840** — No work. Keeps one more open item and the P06 duplication.

**Recommendation:** Option 1 if you choose D2c option 1. If P06 stays a draft, choose Option 4 and keep #558 with it.

**Why:** #558's value is a small inventory, and #830 is now the canonical home for P06. Putting it there removes duplication and keeps unused code out of apps/web. It also separates #558 from #840's #383 vault v4 question, which spec 19 defers until after v1.0 beta without new owner approval.

**Risk:** Minimal. The only loss would be the compile-time name check if it is not ported. Closing #558 changes no code on main.

**Effort after decision:** Under 1 round, about 1 hour of agent work done inside the #830 rebase round. CI runs as part of #830's exact-head run, and #840 needs one push to drop the files. No external people.

**Unverified:** Contents of 'tracker row 6' in the external Feature Completion Tracker (not readable from the repo)


## G3: scanner journal and checkpoint findings (#821, #822, #800, #786, plus #818 owner items a/b/c). Combined recommendation: let #818 own the scanner. LATE-M1 is accepted as a fail-closed limit, #822 and the scanner half of #821 are retired with their refs kept, v4 bookmarks are purged, the replay leak is accepted with its disclosure, and session-only mode stays. Make #800 the only writer for the wallet-attempt journal, take only #821's user-facing panel, and merge #786's bookkeeping.

### D3 — Combined G3 package: approve all seven recommendations at once, or decide item by item
PRs: #818, #822, #821, #800, #786

Two separate problems are tangled across these PRs. The first is scanning: the bookmark that records how far a seller's payment scan got (#822, #821's scanner half, and #818's items a/b/c). The second is the wallet-attempt journal, the on-device list that stops the same invoice being paid twice (#800, #821's journal half, #786). #818 changes how scanning stores its bookmark, so it quietly makes the #822 fix unnecessary. It touches none of the journal files, so it supersedes nothing on the journal side. The package below settles both problems with the least new work and no new privacy or safety risk.

**Why it's yours:** The ledger marks #821, #822, #800 and #786 as OWNER DECISION, and lists #818's open owner items as the replay-lookup hiding design, the legacy scan-history purge and LATE-M1. Some of these set aside an earlier owner approval (the 2026-11-27 presence marker), which only the owner can do.

**Options:**
- **Approve the package: D3a option 1, D3b option 1, D3c option 1, D3d option 1, D3e option 1, D3f option 1, D3g option 1** — One answer unblocks all of G3. #818 gets a small docs-and-purge round. #800 becomes the single journal writer and is finished. #821's user panel is ported afterwards. #822 and #821 are retired with their source refs kept. #786 merges.
- **Decide item by item (D3a to D3g)** — Same information, but each answer can differ. Some combinations do not fit together. For example, keeping #822 (D3a option 4) while purging v4 (D3d option 1) would delete the very bookmark #822 protects on every app load.

**Recommendation:** Approve the package.

**Why:** Every part keeps behaviour fail-closed: no wrong payment status, no extra disclosure beyond what is already stated, and no deleted payment evidence. It removes the older-tab question instead of accepting it. It reuses the most complete safety work (#800) and leaves only bounded engineering. Nothing here touches stopped products, contracts, chains or deployments.

**Risk:** Two dependencies. First, #818 must merge: if it is abandoned, LATE-M1 stays open on main and #822 needs reconsidering. Second, #800 has to be finished by one writer; its current worker has no local checkout.

**Effort after decision:** In total, roughly 7 to 11 fix rounds, about 12 to 20 hours of agent work. Hosted CI is needed on #818, #800 and one small salvage PR. Before release, one person with Firefox and Tor Browser should spend 30 to 60 minutes on a private-window check, unless the CI Firefox lane (#843/#613) is fixed first.

**Unverified:** Whether #818 will merge (its review was still running per the ledger)

### D3a — LATE-M1 and the older-tab risk: settle it through #818's design and retire #822 and #821's scanner half
PRs: #822, #821, #818

While scanning, GhostPay keeps a bookmark ('checked up to block N'). It may only move the bookmark after filing every payment it found into the seller's encrypted invoice records. On main, if the browser cannot open that storage, the bookmark never moves and every scan restarts from the beginning: slow, but never a wrong status (LATE-M1). #822 (and an older copy inside #821) adds a 'this seller has no invoice records here' marker so the bookmark can move when there is nothing to file into. The older-tab risk works like this. A tab still running an older GhostPay build does not know about the marker. If that tab creates the seller's first invoice while the new build is not scanning, and the new tab's storage later fails to open, the new tab trusts the stale 'no records' marker and moves the bookmark past blocks that could hold that invoice's payment. The old tab deletes or corrupts nothing, and the money stays on chain at the one-time address. But the invoice can keep showing unpaid until the seller rescans from an earlier block, so a buyer might be asked to pay twice. #818 changes what the marker would protect. Its app keeps the bookmark inside the same encrypted IndexedDB database as the invoice records and no longer uses the old localStorage bookmark that #822 guards, so on top of #818 the marker protects a path the app no longer uses.

**Why it's yours:** The owner approved the presence-marker approach on 2026-11-27 (main SECURITY_FINDINGS, LATE-M1 row). Both #821 and #822 list as an owner decision: 'accept the older-build residual, or keep the fallback off for one release'. The ledger marks both 'OWNER DECISION: older-tab risk'. Option 1 sets that earlier approval aside.

**Options:**
- **1. Settle LATE-M1 through #818 (no fallback that moves the bookmark without storage); retire #822 and #821's scanner commits with refs kept** — There is no older-tab risk at all. Under #818, when the browser refuses storage outright, Scan runs session-only (see D3f). For other storage failures, Scan stops with 'Encrypted scan storage is unavailable. The checkpoint was not advanced.' The LATE-M1 row becomes 'accepted, fails closed'. CKPT-L1 is noted as expected to close via #818's IndexedDB bookmark with compare-and-swap. If #818 is ever abandoned, #822 is the version to revisit.
- **2. Accept the older-build residual and port the marker onto #818's encrypted bookmark** — Bookmark progress returns in more failure cases, but this needs a new asynchronous commit guard. The coordinator required that guard before any fallback on #818's path (comment 7336568520). Roughly 3 to 5 fix rounds plus review and CI. The older-tab residual and 'localStorage is not transactional across processes' both remain.
- **3. Ship the marker unused now and turn the fallback on one release later** — Removes the pre-marker older-tab case for real users, but needs the same port onto #818 spread over two releases. Nothing is released yet (README Status), so waiting a release gains little.
- **4. Merge #822 as written on top of #818** — About 1,400 lines and conflicts in Scan.tsx, reconciliationVault.ts, locale files and securityKeys.ts, all to guard a bookmark path #818's app no longer uses. Almost no user benefit, and the residual stays on paper.

**Recommendation:** Option 1.

**Why:** #818's only production services factory (apps/web/src/lib/defaultServices.ts) always sets privateScanStore. The bookmark therefore lives in the encrypted 'ghostpay-reconciliation-encrypted' IndexedDB database, and #822's gate wraps services.checkpoints (the v4 localStorage store), which that path does not use. LATE-M1 affects availability only: it does not risk funds or leak data, and today it fails closed. #821's scanner copy also lacks #822's two later fixes for reproduced bugs (5f9faeda grant binding and fd176a52 run latch), so #821's scanner half must not be merged under any option.

**Risk:** Under #818, a seller whose storage is broken (rather than refused) cannot scan until they fix storage, for example by freeing space or reloading. That is slightly stricter than main, where the scan runs but restarts each time. If #818 does not merge, LATE-M1 stays open on main.

**Effort after decision:** About 1 round, under 1 hour of agent work: update the LATE-M1 and CKPT-L1 rows and DEVIATIONS on #818's branch, then retire #822 with an evidence comment. Retire #821 after its panel is salvaged (D3b). This runs in #818's normal CI and needs no external people. Add a real two-browser-process test of CKPT-L1 to the release checklist.

**Unverified:** #818's behaviour when the encrypted store cannot be opened was read from source, not executed; Whether #818's IndexedDB bookmark with compare-and-swap actually closes CKPT-L1 (no two-process browser test); How often real Firefox or Tor Browser private windows refuse IndexedDB

### D3b — Wallet-attempt journal (QA-I1, REV-I6): finish #800 as the only vehicle, decline #821's 96/75,000 limit, salvage #821's user panel, merge #786
PRs: #800, #821, #786

Before asking a wallet to send money, GhostPay writes an 'attempt' record so a reload or a second tab cannot pay the same invoice twice. QA-I1: if the browser's backup copy of that list is corrupted, GhostPay blocks every send, which is safe, but explains nothing and offers no repair. REV-I6: the list has fixed limits of 128 records and 100,000 characters. Large records hit the character limit before 128, and merging an old copy into a nearly full list can lock the tab. #800 and #821 fix this differently on the same files, a coordinator hold stops either from overwriting the other, and #818 touches neither.

**Why it's yours:** Ledger rows: '#800 OWNER DECISION: REV-I6 journal limit design vs #821; txDigest' and '#786 OWNER DECISION: REV-I5 record + REV-I6 options'. The coordinator called #821's 96-record / 75,000-character admission limit 'a proposed admission policy, not accepted' (comment 7335644361). The owner's 29 Nov approval (recorded in coordinator comment 7254175099) covers guarded QA-I1 recovery and separate REV-I6 admission and storage limits, but does not pick a design.

**Options:**
- **1. #800 is the single journal vehicle; decline 96/75,000; port #821's panel afterwards; merge #786** — Stored limits stay at 128 / 100,000 and the stored format is unchanged, so older open tabs still read everything. A new attempt is refused when completing all outstanding hashes would no longer fit, using measured sizes as the owner's 29 Nov direction asked. #800 also refuses unsafe attempts before any wallet or RPC call (wallet.ts preflight), fixes a merge that could drop a transaction digest (txDigest), protects returned hashes on unload, and makes the confirmed clear atomic. Still to do: web test failures at the last report, a fault test the coordinator required for legacy bytes changing mid-migration, a real browser-restart e2e, independent review, and a rewritten PR body (it still says 'test-only').
- **2. Use #821's journal half instead** — It looks more finished: full local suite and e2e green, an independent AI review, and the user panel already built. But the coordinator found it misses #800's controls: the txDigest loss, recovery staged before confirmed clear, and zero-call checks that cover only send and sign (main and #821 still call eth_accounts and eth_chainId before refusing). Porting those is more work than porting the panel, and its admission limit is fixed 25% below the stored limit.
- **3. Defer both until after beta** — Main stays fail-closed with no wrong sends. But a QA-I1 user gets no guidance short of clearing site data, and REV-I6 can still lock a tab near the limit.

**Recommendation:** Option 1. Record a single-writer handoff so only one worker writes #800. Decline 96/75,000. After #800 merges, port #821's WalletAttempts explanation, diagnoseAttemptJournal and the combinedOverLimit message in one small PR, then retire #821. Update #786's REV-I6 and QA-I1 rows to point at the outcome, then merge it.

**Why:** #800 carries every control the coordinator and the owner's 29 Nov direction require, and keeps the stored limits compatible. #821's unique value is the user-facing explanation, which is small and easy to move. #786 still corrects main's REV-I5 row, which names a branch instead of merge commit bc1e1523.

**Risk:** #800's current worker has no local checkout (git ls-remote fails on DNS, per H72 to H74) and advances one hosted-CI cycle at a time. A writer with local tests would be faster, but needs a clean handoff so two writers never touch it. #800 bundles QA-I1 and REV-I6, while the 29 Nov direction preferred separate PRs with QA-I1 first; the owner can waive that or ask for a split (about 1 extra round). Repo-wide, ts-check fails on the ws advisory until the dependency fix in #827 lands.

**Effort after decision:** After D3c is answered, about 4 to 7 fix rounds (roughly 8 to 14 hours with local tests): fix the remaining web tests, add the legacy fault test and the persistent-profile restart e2e, run an independent review and fix its findings, rewrite the PR body, then compose onto main after #832 and #818. The #821 panel port then takes 1 to 2 rounds (2 to 4 hours), and #786 one short round. Full hosted CI (web unit, lint, typecheck, lean and full e2e) is needed on each exact head. No external people.

**Unverified:** #800's current CI result on head 3cd8e1d4 (H74 reported web unit and typecheck queued at 06:34 UTC; not re-read); The owner's 29 Nov approval exists only in a coordinator PR comment, not in a committed document

### D3c — #800: allow a local-only journal check before the wallet is contacted, and refuse a known duplicate before the consent dialog
PRs: #800

#800 checks the on-device attempt list before talking to the wallet, so a known duplicate is refused without the wallet or RPC provider learning anything. Two older tests expect something else. One says the app must not even read the local list when the wallet account changes at the last moment; #800 now makes one local read. The other expects the wallet consent dialog to appear when retrying a known duplicate; #800 refuses before showing it. The coordinator said not to relax the 'no-read' rule without an owner decision.

**Why it's yours:** #800 comments 7363969840 and 7365819354: 'obtain owner decision on the explicit no-read criterion before changing it. Do not relax it silently.' The no-read test is tied to #367, which the ledger now assigns to W-F salvage.

**Options:**
- **1. Allow the local-only read and refuse known duplicates before the consent dialog** — The tests are rewritten to forbid any write, any wallet or network request, and any change to stored bytes. They keep a positive check that a genuine first payment still shows consent and account checks. This matches the 29 Nov direction that unsafe failures make zero wallet or provider requests.
- **2. Keep the strict no-read rule** — #800 must move its duplicate check after the wallet's eth_accounts and eth_chainId calls. The wallet then learns about an attempt that is refused anyway, which is the gap the coordinator found in main and #821.

**Recommendation:** Option 1.

**Why:** Reading the browser's own storage tells nobody outside the device anything. The protection that matters is no request to the wallet or RPC and no write. Refusing before consent means nothing is disclosed, so there is nothing to consent to.

**Risk:** Low. Per H70's logs, the existing send and account-change assertions in the final-account test still pass; only its no-read line changes.

**Effort after decision:** Part of D3b's first round: under 1 hour to adjust two tests with the agreed positive checks. Needs hosted web CI. Coordinate the test path with W-F, which owns #367.

**Unverified:** The exact current failure set on #800 head 3cd8e1d4

### D3d — #818 item (a): purge the old v4 scan bookmarks the same way as v1 to v3
PRs: #818

Main stores each seller's scan bookmark in plain localStorage under 'ghostpay.scan.checkpoint.v4.*'. The slot name is derived from the viewing key, and the value is the next block number plus the last block's number and hash. #818 replaces it with an encrypted, authenticated history (v5) and never reads v4, so the upgrade already means one rescan from the start block. #818 deletes v1 to v3 on every load, as main does. The lead review took v4 back out of that purge until the owner decides (B2, commit 4cd9399c).

**Why it's yours:** Deleting a stored format is a data-retention call. #818's DEVIATIONS says 'OWNER NOTE, not decided: v4 scan cursors' and offers purge, migrate or leave; the ledger lists it as an owner item.

**Options:**
- **1. Purge v4 together with v1 to v3** — Removes leftover plaintext scan metadata that the new Scan page cannot show or clear. No rescan beyond the one the upgrade already causes. A still-open old-build tab loses its bookmark and rescans. Nothing is released, so only testers are affected.
- **2. Leave v4 in place (current #818 head)** — Nothing is deleted, but stale plaintext bookmarks stay indefinitely, showing that this browser scanned for a seller and roughly how far.
- **3. Migrate v4 into v5** — Saves one rescan, but imports an unauthenticated plaintext bookmark into the authenticated history, which #818's design refuses ('its untrusted values are never read'). The migrated bookmark would have no saved payments behind it. The most work and the weakest safety.

**Recommendation:** Option 1.

**Why:** The v4 bookmark is not a recovery record (keys and payment records live elsewhere), v5 already ignores it, and deleting obsolete plaintext metadata fits the protected retention-control and minimal-metadata rules. The rescan cost is already paid by the upgrade.

**Risk:** Low. Downgrading to an older build means a rescan from the start; testers relying on a v4 bookmark lose it.

**Effort after decision:** Under 1 hour, 1 commit on #818: widen the purge pattern to v1 to v4, flip the test that checks a v4 key survives, update DEVIATIONS. Runs in #818's CI.

### D3e — #818 item (b): accept for beta that the RPC provider can see which past blocks hold saved payments, with the disclosure kept
PRs: #818

When a seller resumes a scan, #818 re-reads the blocks of every payment it already saved and re-checks each one, because it never trusts its own stored 'paid' flag. Those re-checks ask the RPC provider for each payment's receipt or transfer logs, so the provider can tell which past blocks hold the seller's payments and can link one resume to the next. Main already discloses that checking a matched router payment 'can reveal which announcement is yours'; #818 repeats that on every resume, and its scan disclosure now says so. Random cover reads were tried and removed after review: they could not hide the re-check lookups and could be filtered out across resumes.

**Why it's yours:** #818 calls hiding replay 'an open design decision', and the ledger lists 'replay-lookup hiding design' as an owner item.

**Options:**
- **1. Accept for beta with the truthful disclosure; open a post-beta design item** — No code change in the scanner. Finish the disclosure in privacy.html: #818 lists its Scan row and call-graph finding 7 as not yet updated.
- **2. Design a reduction before beta** — Possible directions (my suggestions, in no PR and unreviewed): re-check only payments not yet past the finality depth, or re-check on demand. Needs privacy review and several rounds, and delays #818, which carries 14 subsumed PRs.
- **3. Drop the re-checks and trust saved flags** — Removes the leak but undoes #818's protection against stale or reorganized payments. Not recommended.

**Recommendation:** Option 1.

**Why:** The leak is disclosed, not silent, and is the same kind main already discloses. That fits the 'truthful network disclosures' and 'no anonymity claims' rules. Holding #818 for it would block a lot of finished core work.

**Risk:** A provider that logs requests can link a seller's resumes and learn which blocks hold their payments. Users who mind should use a provider they trust.

**Effort after decision:** About 1 small round, under 1 hour: update the privacy.html Scan row and call-graph finding 7. Covered by #818's CI. The design item comes after beta.

**Unverified:** The review conclusion that cover reads cannot hide the re-check lookups was not checked independently

### D3f — #818 item (c): keep session-only scanning when the browser refuses storage, and require a real Firefox/Tor check before release
PRs: #818, #821, #822

Before #818, Scan stayed disabled when the browser refused IndexedDB, as some private windows do. #818 lets Scan run for that page only, with a visible notice. It saves no bookmark, history, invoice reconciliation record or legacy progress, and each scan starts from the start block. Only outright storage-refusal errors trigger it; quota and unknown failures still stop the scan. It does not pre-decide LATE-M1: it writes nothing and never moves a saved bookmark, so either LATE-M1 choice could sit on top of it.

**Why it's yours:** #818 records that the bypass 'does NOT pre-decide LATE-M1 (#821/#822, owner decision)'. It was verified only in Chromium with simulated refusal, and the ledger notes 'Real Firefox/Tor private-mode run not done'.

**Options:**
- **1. Keep it; add a real Firefox and Tor Browser private-window check to the release checklist** — Private-window users can scan, and nothing persists. Payments seen there are not filed against invoices, and such a window cannot hold stored invoices anyway.
- **2. Keep it, but require the real-browser check before #818 merges** — Same behaviour, but #818 waits for a person with Firefox or Tor Browser, or for a working CI Firefox lane (#843 is on hold because Firefox crashes in CI, #613).
- **3. Remove it** — Scan is disabled again in browsers that refuse storage, which works against the protected 'Tor compatibility' goal.

**Recommendation:** Option 1.

**Why:** It writes nothing, so it cannot corrupt data or leave anything at rest, and it supports Tor compatibility. The real-browser run is a qualification step, not a design question. Blocking #818 on an unavailable Firefox lane would stall unrelated core work.

**Risk:** Untested in real Firefox or Tor Browser. If those browsers report refusal with a different error, Scan shows the fail-closed message instead of running session-only, which is safe.

**Effort after decision:** No code. Before release, one person with Firefox and Tor Browser (about 30 to 60 minutes), or the CI Firefox lane once #613/#843 is fixed.

**Unverified:** Recent Firefox ESR private windows are expected to provide in-memory IndexedDB (#818 says this is unverified)

### D3g — Journal recovery extras: no destructive reset, no batch clear mode and no larger stored limit for beta
PRs: #821, #800, #786

Three heavier recovery ideas came up. One is a 'reset the corrupted attempt list' button (QA-I1). Another is a batch review-and-clear mode for an over-limit merge of copies (REV-I6). The third is raising the stored 128-record limit. A reset could erase the only proof that a payment was already sent, so a second payment could follow; raising the limit breaks older open tabs, which refuse more than 128 records.

**Why it's yours:** #821 lists these as owner decisions 1 and 2. The owner's 29 Nov direction set their conditions: no reset without per-invoice independent chain reconciliation, and no cap increase without old-tab version fencing.

**Options:**
- **1. None for beta: stay fail-closed, add the explanation panel (D3b), keep the existing per-attempt confirmed clear** — An affected user stays blocked from sending and gets clear recovery steps. No evidence of an earlier attempt is ever erased automatically.
- **2. Build the reset with per-invoice chain reconciliation** — The client cannot do that reconciliation yet (#821). This is feature-sized new work, several rounds plus review.
- **3. Raise the stored limit with version fencing** — Needs hard-reload or version fencing for old tabs and a new test matrix (128/129/256/257 records). Several rounds for little beta value.

**Recommendation:** Option 1.

**Why:** It meets the owner's 29 Nov conditions without new feature work. The confirmed per-attempt clear already exists in the Wallet attempts panel, and #800 makes it work near the limit.

**Risk:** Rare users with a corrupted or over-limit list stay blocked until they follow the documented steps.

**Effort after decision:** None beyond D3b.


## G4: vault formats and timestamp retention (#840, #383, #587, #609, #558, #559)

### D4a — Erasing saved invoice and receipt times from the encrypted vault: keep it deferred, approve #840 as it is, or approve only parts
PRs: #840, #383, #587, #609

When a seller saves an invoice for payment matching, GhostPay writes the moment it was saved (the registration time) into the seller's encrypted local vault. Archived receipts get an 'archived at' time the same way. #383 adds an opt-in button on the Scan page that erases the registration times. #840 has already ported #383 onto current main and applied review fixes. #587 (with its test fixture #609) would also erase receipt times. The privacy gain is small, for four reasons: (1) the times are already encrypted; (2) in the browser flow the invoice's own creation time is written moments before the registration time and is kept; (3) receipt, observation and reorg times are all kept; (4) backups made before the cleanup still hold the erased times. The cost is a one-way change to the vault format (v3 to v4, and v5 for #587). After a cleanup, older GhostPay builds and older command-line builds cannot open that vault or any backup taken from it.

**Why it's yours:** You deferred this yourself on 2026-11-26, until after the v1.0 beta: 'No worker may claim or implement it without new owner approval' (ACTIVE_WORK.md entry of that date; spec 19 lines 47-53; the same note is posted on #383, #587 and #609). Tracker row 4 declined #587 for the beta. Only you can reverse that. The question itself is a product trade-off: a small privacy gain against compatibility risk on recovery-critical data.

**Options:**
- **1. Keep the deferral (nothing from #383, #587 or #609 lands for the beta)** — No change for users. The vault stays on v3, so backup and restore compatibility is unchanged. The registration and receipt times stay inside the encrypted vault through the beta. The on-screen retention controls already on main (#676) stay, so the protected 'retention controls' item in AGENTS.md is not abandoned. #840 is closed with a note that keeps its branch (privacy/dormant-modules-20261203 at 6c48da4c) as the up-to-date starting point after the beta. #383, #587 and #609 stay open and untouched, as decided on 2026-11-26.
- **2. Accept #840 as it is** — It is not actually dormant. #840 places the cleanup panel inside the reconciliation ledger with no profile or flag gate, and the beta's lean Scan page renders that ledger. The panel would therefore ship live in the beta, with consent off by default. This reverses your 2026-11-26 deferral and adds a one-way format step to the beta's recovery path. It also cannot merge cleanly: it still carries the P13 merge commit (008a89d0f) that #844 now replaces. Its user-guide text, 'pending owner approval; not part of the beta', would become false. Hosted CI on head 6c48da4c is not confirmed green, and the native-browser test invoice-timestamp-retention.spec.ts has never run.
- **3. Accept only parts: (a) only the dormant #558/#559 modules (see D4b), or (b) only the code that can read the new v4 format, with no button and no v4 writes** — (a) No change for users. Covered in D4b. (b) Beta builds could later open vaults cleaned by a post-beta version, which avoids a future compatibility problem. It still changes how recovery-critical vault data is read during the beta, partly reverses the deferral, and needs its own review and tests. Because the beta could never create a v4 vault, real data would not exercise that reading code.

**Recommendation:** Option 1: keep the deferral for the whole chain (#383 through #840, #587 and #609). Close #840 with a preservation note, keep its branch, and record in spec 19 that 6c48da4c is the starting point after the beta. When this is resumed after the beta, ship in two steps: first a release that can only read v4, later the cleanup button. Also run the checks spec 19 already requires: a review of the vault code, CLI compatibility, and restore tests for backups taken both before and after cleanup.

**Why:** Nothing new has changed the reasoning behind the 2026-11-26 deferral. The gain is still small: the invoice creation time stays, other times stay, old backups keep the times, and everything is already encrypted. The cost still lands on the data the beta exists to protect, which is backups and recovery. 'Accepting #840 as dormant' is not possible, because the panel is live on the lean Scan page. The PR also carries a P13 commit that has been replaced. Keeping the deferral removes no protection that exists today.

**Risk:** Low. During the beta, anyone who can decrypt a seller's vault (an unlocked device or a known passphrase) can still read registration and receipt times. In that situation they can also read invoice creation times, amounts and payment history, so the extra exposure is marginal. The #840 port will drift from main and will need about 1 to 2 rounds of re-porting when work resumes. #587 is far more out of date: main has moved 1,624 commits past #383's base.

**Effort after decision:** Option 1: about half a round, under 1 hour of agent work. Post a decision comment on #840 and close it, keeping the branch. Update #840's ledger row. Add a one-line pointer in spec 19; this is docs-only and can ride the next ledger or docs PR's normal CI. No outside people are needed. For comparison: Option 2 is about 3 to 4 rounds (6 to 10 hours). It needs the P13 commit stripped, full hosted CI including the browser lanes, a native-browser run of the retention test, before/after backup-restore tests, acceptance of the ADR addendum, and copy fixes. Option 3b is about 2 rounds (3 to 5 hours) plus CI and a careful review. Resuming #587 would add another 3 to 5 rounds.

**Unverified:** Hosted CI result on #840 head 6c48da4c. GitHub reports mergeable_state 'unstable'; the individual checks were not read.; That the cleanup panel would appear in the built lean bundle. This is inferred from source only; no build was run for this brief.; How close the registration time is to the creation time for invoices registered through the CLI reconcile command or by import. The browser path was checked; the others were not.; Whether anyone holds older app or CLI builds. Nothing is deployed, so today the compatibility cost is prospective.; The exact size of the conflicts when re-porting #587 onto current main. Not measured beyond the 1,624-commit gap.

### D4b — The dormant #558/#559 privacy groundwork: merge onto main as dormant code, or keep on their branches
PRs: #558, #559, #840, #830

These are two small, finished pieces of groundwork for future privacy features. #558 is a list that maps six existing key operations to 'view', 'spend' and 'invoice-sign' roles. It is the first slice of P06 key-role separation. #559 is a function that tells 'this local history is complete and empty' apart from 'we don't know'. It is groundwork for P08 linkability warnings. Neither is called by the app, neither reaches users, and neither is one of the ten stopped products. #840 re-ported both onto current main in commit adf95ca2d, with specs and handoffs: 29 and 38 lines of source plus tests. Their original branches are 1,818 commits behind main.

**Why it's yours:** Your 2026-11-26 decisions (tracker section 8b, row 6) recorded '#558/#559 dormant future modules: do not merge', with the PRs left open 'for the owner to close or keep'. Tracker section 9 still lists 'accept onto main dormant, or keep on branch?' as your question. #558 is also tied to the P06 keystore proposal #830, which is waiting for your review.

**Options:**
- **1. Keep on branches (current state)** — Zero work and zero risk now, and no change for users. The work stays preserved under the stop-work preservation rules: #558 and #559 open, plus the current-main port on #840's branch. It may need a small re-port later.
- **2. Merge both onto main as dormant code (a small fresh PR with only adf95ca2d and its docs, without #383 or P13)** — No change for users. The code stays compiling and tested against main. Main gains unused code that release checks must keep dormant. Merging #558 now fixes the P06 role names before you have decided on #830.
- **3. Merge #559 now; decide #558 together with #830** — Preserves the P08 classifier on main, though it stays unused until a trusted history provider exists. Keeps P06 choices in one decision.

**Recommendation:** Option 1: keep both on their branches for now. Decide #558 at the same time as the P06 keystore review (#830): merge it alongside #830 if you accept #830, otherwise close #558 with a preservation note. #559 waits until a P08 history provider is actually being built.

**Why:** Neither module does anything for beta users. Merging unused code only enlarges what release checks must prove is dormant. #558's role list has to match #830's role names, so deciding it separately risks rework. Nothing has changed since your 2026-11-26 'do not merge', except that an up-to-date port now exists, and closing #840 keeps that port preserved on its branch.

**Risk:** Minimal. The code may need about one round of re-porting when P06 or P08 work resumes. No user-facing or recovery impact either way.

**Effort after decision:** Option 1: nothing beyond a one-line ledger note, which fits into D4a's cleanup. Option 2 or 3: 1 round, 1 to 2 hours of agent work, then normal CI for the web and hygiene workspaces. Run the lean-bundle guard to confirm nothing ships. No outside people are needed.

**Unverified:** That the lean build actually tree-shakes apps/web/src/lib/keyRoleInventory.ts. It has no importer and type-only imports, but no build was run, and the path is outside the future/ folders that the lean guard covers.; Whether #830's final role names will match #558's list. #830 was not reviewed for this brief.


## G5: PR #819, the Mythril findings and the switch that would let the contract scan pass

### D5a — Mythril's 13 findings: approve the AI-proposed verdicts so the contract scan can pass?
PRs: #819, #763, #212, #225, #255, #834, #720, #832

Mythril is an automatic scanner that reads the smart contracts and flags code patterns that are sometimes dangerous. It flags the same 13 items on every run (10 Low, 3 Medium). Ten of them are in the policy-account factory, which has never been deployed. The AI analysis in #819 says none of the 13 is a real vulnerability: 5 are intended design (for example, deadlines that use block time), 4 are scanner mistakes, and 4 are one known weakness that #819 proposes to accept. That weakness: if the factory's fee token ever stops working, nobody can create new policy accounts through that factory. It is already on record as audit finding M-03. The scanner has no way to mark findings as already reviewed, so its CI job fails on every PR that touches the contracts and on every nightly run, the release build refuses to run, and a real new finding would be lost among the old ones. #819 adds a checker that recognises each of the 13 by exact fingerprint. It lets them pass only after you mark each one approved. Accepting security findings is your call, not an agent's.

**Why it's yours:** This is a decision to accept security risk, including a known weakness that could block new accounts (M-03, still open). The registry, the decision packet and the coordinator's review on #819 all say only the owner may change an entry's ownerApproval field. The coordinator also asked that the stored 'make the checker decide pass or fail' patch not be applied on an agent's authority.

**Options:**
- **1. Approve all 13 after one independent re-check, then let the checker decide pass or fail (recommended)** — Rebase #819. A fresh reviewer (not the session that wrote it) re-checks the 13 verdicts against the source and re-runs the cited tests. You then give written approval. A follow-up PR marks all 13 entries approved and applies the stored patch (docs/audits/mythril-disposition-gate-authority.patch), so contract-analysis.yml and release.yml let the checker decide pass or fail. Result: the Mythril job passes, and Mythril no longer blocks release builds. It fails again by itself if a finding is new or moved, if the contract sources, their imports or the scanner change, if a cited test changes, or on 2027-06-01 when the approvals expire. The four 'accepted weakness' items (R7, R8, R12, R13, which are M-03) are accepted for the testnet beta only.
- **2. Approve all 13 now, exactly as packaged** — Same end result, about one round faster. It relies only on the authoring session's analysis plus the coordinator's check. That check already found one record the packet had missed (R13): the packet first said 12 records when there were 13.
- **3. Merge #819 in report-only mode now and decide approvals later** — Adds the fingerprint checker and a per-run summary (known vs new findings) to CI, so a new finding becomes visible. It also lets the Mythril parts of #212, #225 and #763 be closed as superseded. No risk is accepted yet. The Mythril job keeps failing and the release build stays blocked.
- **4. Change the contracts so the scanner stops flagging (packet option B)** — Days of work and a new review cycle. At best it removes R5 and R9, and possibly R11 and R12. The others still need approval, or the job keeps failing. The cheapest fix for R7, R8, R12 and R13 would weaken the exact-balance safety rule in CONTRACTS_SPEC.md. Any contract source change makes all 13 entries stale and needs fresh Mythril, Slither and Echidna runs, gas, NatSpec and spec/DEVIATIONS updates.
- **5. Keep the job failing and do nothing (packet option C)** — No work. Every contracts PR and every nightly run keeps failing this job, and release.yml cannot build a tagged release (RELEASE_READINESS_20261126 lists this as release blocker 2). A real new finding looks the same as the 13 known ones. The Mythril parts of #212, #225, #255 and #763 stay in limbo.

**Recommendation:** Option 1, with three conditions. (a) Do it after batch #832 is merged and after the copy of MythrilFactoryPostFeeRead.t.sol that #834 also adds is reconciled. (b) Do it only if the GhostPayRouter contract part of #720 stays deferred. Spec 13 §2 says that change is deferred and needs a re-audit, and ADR-0030 is not on main. GhostPayRouter is one of the five scanned contracts, so landing #720 would make every approval stale. (c) Record that the M-03 weakness (R7, R8, R12, R13) is accepted for testnet beta only and must be fixed or re-decided before any policy-account factory is deployed.

**Why:** None of the 13 is a confirmed vulnerability, and nothing is deployed. In plain terms: R1–R3 are deadline checks that use block time (block producers can shift the time by a few seconds; this is intended). R4, R6 and R10 are scanner mistakes about the clone, the reentrancy guard and a fixed token address. R11 says 'return value not checked', but it is checked; the only side effect is that a token needing more than about 7.7 million gas could lose GhostPay's own fee, not user funds. R5 and R9 (Medium, intended) are the order of calls when creating an account: someone who front-runs only creates the victim's own account. R7, R8, R12 and R13 are the fee-token dependency (M-03 in docs/audits/02-security-review-contracts.md). ADR-0023 already says to fix M-03 in the next policy-account revision. The policy-account feature is experimental and off by default (VITE_GHOSTPAY_EXPERIMENTAL_POLICY), and AppLean has no policy route, so beta users are not exposed. The fixes that would silence the scanner either weaken a safety rule (R7, R8, R12, R13), change the spec (R1–R3, R11), or leave most findings in place. A permanently failing job hides new findings. The checker fails closed: the author reports 13 out of 13 deliberately broken versions caught, and R13 was caught as UNLISTED_ISSUE. An independent re-check is cheap and justified, because the packet's own count was wrong once (12, then 13). Contract sources, scanner scripts, OpenZeppelin libraries and foundry.toml are unchanged between the analysed commit 0934ea09 and current main 09af80e3, so the fingerprints are still valid today.

**Risk:** The verdicts are AI analysis, not an audit. If a 'scanner mistake' verdict is wrong, that finding stays silenced until the approvals expire or the source changes. R8, R12 and R13 depend on scanner timeouts and appear only in some runs, so a future timeout-dependent finding could make the job fail now and then (correct behaviour, but noisy). The approval check validates format, not who approved (see D5b). Approving now and later landing #720's router change or #255's scanner hardening makes all 13 approvals stale. That costs a refresh round but is not a safety hole, because the check fails closed. An external audit is still required before mainnet.

**Effort after decision:** About 3 fix rounds, 4–8 hours of agent work, no external people. Round 1 (1–2 h): rebase #819 on main after #832. The only merge conflict is docs/ai/ACTIVE_WORK.md. #832's ws 8.23.0 bump and the CDL link fix should clear the ts-check and e2e failures that #819 inherited from main (unverified until CI runs). Also reconcile MythrilFactoryPostFeeRead.t.sol and .gas-snapshot with #834: #834 adds the same file without #819's 4-line provenance header, which changes R12's evidence digest. Round 2 (2–4 h): independent re-check, plus one full contract-analysis CI run. Round 3 (1–2 h): the approval PR (13 ownerApproval edits plus git apply of the stored patch) and one more CI cycle, which must show the job passing. Each CI cycle includes the Mythril job: about 50 minutes measured locally on 4 vCPU; hosted duration unverified. Your time: about 15–30 minutes to read the re-check summary and give written approval. Afterwards, close #212, #225 and #763, and the Mythril parts of #255, as superseded with evidence.

**Unverified:** Whether the 13 verdicts are correct: AI-assisted analysis only; no Mythril run or forge test was re-run for this brief; Whether contract-analysis / mythril is a required status check on main; Hosted CI duration of the Mythril job (about 50 minutes measured only locally on 4 vCPU); Whether rebasing onto #832 actually clears the ts-check (ws advisory) and e2e (CDL link) failures on #819; Whether #834's other test changes alter the import set behind any cited evidence test (the checker would report EVIDENCE_CHANGED if so)

### D5b — How your approval is recorded and protected (the packet's branch-protection precondition)
PRs: #819

The checker only checks that an approval looks right (status, name, date, PR link). It cannot tell whether you or an agent wrote it. The packet and the coordinator ask you to first turn on branch protection with a required owner review (or a CODEOWNERS rule), so that only you can approve. On this repo, though, PRs are opened under your own GitHub account (for example, #819 is opened by djshellshoxxx and its commits are authored by `claude`). GitHub does not let a PR's author approve that PR, so a 'required owner review' would likely block every agent-opened PR, including the lead's normal merges, unless agents get their own separate account.

**Why it's yours:** Only you can change repository protection settings or decide who may sign off on security risk. The coordinator asked that protections not be changed on an agent's authority.

**Options:**
- **1. Approve in writing now; set up real separation before any production step (recommended)** — You approve in your own message. The approval PR quotes it, and the rule 'agents never set ownerApproval without a quoted owner message' is added to the packet and to the lead's review checklist. Low friction, and the merge queue keeps working. An agent using the same credentials could still technically forge an approval. This is limited by the lead's review, the 2027-06-01 expiry, the checker failing again on any change, and the fact that nothing is deployed. Before any mainnet or production use, add a separate GitHub account for agents and then turn on branch protection.
- **2. Turn on branch protection with required review now, as the packet says** — Strongest control. It needs a separate GitHub account or token for agents first; otherwise agent-opened PRs (including the consolidation merges) cannot satisfy the required review. It changes how every merge works mid-consolidation and needs your setup time.
- **3. Make the approval commit yourself in the GitHub web editor** — The commit history then shows you, not `claude`, as the author. Tedious: 13 JSON blocks to edit. CI does not enforce it unless the checker is extended to check the commit author, which is an extra fix round.

**Recommendation:** Option 1. Give a written approval for the testnet beta now. Make a separate agent account plus branch protection a precondition before any production or mainnet step.

**Why:** GhostPay is testnet-only, unaudited and not deployed, and the contracts can still be changed. As written, the precondition probably conflicts with how PRs are opened and merged here, because PRs are opened under the owner account. The checker already fails closed on any change, so a forged approval could only silence a finding with that exact fingerprint until it expires.

**Risk:** Until accounts are separated, GitHub cannot tell an owner approval from an agent-written one. The protection is process (a quoted owner message plus the lead's review), not technical.

**Effort after decision:** About 0.5 hours of agent work, folded into D5a round 3. No external people. Later: about 30 minutes of your time to create an agent account and turn on branch protection before any production step.

**Unverified:** Current branch-protection state of main (last documented 2026-11-18 as none; not re-checked, because that endpoint is outside this brief's allowed reads); Whether a separate bot account or token already exists for agent pushes or merges


## G6: dependency bumps and alerts (#806 minor/patch, #87 major, #492 GitHub Actions, plus the Dependabot alert check and config)

### D6a — #806: 13 minor and patch npm updates. Two causes break 28 CI checks.
PRs: #806

Dependabot, GitHub's update bot, bundled 13 small version updates into one PR. Most are test and build tools. One is viem, the library the app uses to build and sign Ethereum transactions, so it matters for security. The PR fails 28 CI checks, for two reasons. First, the repo deliberately pins one privacy-pools SDK to viem 2.57.13 (a root 'override'). Most workspaces moved to 2.58.8, so the lockfile now holds 25 copies of viem across two versions, and their types clash. That stops the web, Pages, beta and end-to-end jobs before any payment test runs. Second, the test-coverage plugin ended up in the wrong folder, so the CLI coverage job cannot start on Linux, Windows or macOS. No package jumps a major version and every pin is still exact, but THIRD_PARTY.md was not regenerated. Packages: viem 2.57.13->2.58.8 (runtime in 23 workspaces, including apps/web, apps/relayer, core-crypto and tx-review; SECURITY-RELEVANT); @zama-fhe/sdk 3.7.1->3.9.0 (optional dependency of the deferred confidential-amounts backend; pulls @fhevm/sdk 0.13.2->0.13.9; crypto-relevant); vite 8.3.5->8.4.0 and @vitejs/plugin-react 6.1.2->6.3.0 (they build the shipped Pages bundle; vite adds two new MIT dev transitive packages, napi-windows-process-start-time 0.1.0 and @rolldown/binding-wasm32-wasi 1.3.4); vitest 5.0.5->5.1.2 and @vitest/coverage-v8 5.0.5->5.1.2 (67 workspaces); typescript-eslint 8.73.0->8.74.0, prettier 3.9.10->3.10.1, fast-check 4.10.2->4.11.0; @playwright/test 1.64.1->1.65.1; @testing-library/user-event 14.6.8->14.6.13; @types/react 19.3.0->19.3.3; axe-core 4.14.0->4.14.1.

**Why it's yours:** The ledger marks it OWNER DECISION. An earlier coordinator put it on HOLD and said a properly assigned dependency owner should split it. Nobody has been given that job. Taking it means changing the signing library and the tools that build the shipped bundle in the middle of consolidation, so it is a priority call only you can make.

**Options:**
- **Merge after CI (as is)** — Not possible today: 28 checks fail on the exact head. Any fix pushed to the Dependabot branch gets overwritten at its next refresh.
- **Split: a new lead-owned PR with only the tooling updates, then close #806 as superseded** — Lands vitest and coverage together, plus prettier, typescript-eslint, fast-check, playwright, vite, plugin-react, user-event, @types/react, axe-core and jsdom 31 (taken from #87), on a cleanly regenerated lockfile. viem stays on 2.57.13 and @zama-fhe/sdk on 3.7.1. Signing code does not change. The Pages bundle changes because of vite, so CI's Pages and beta jobs must pass.
- **Defer (leave held)** — Nothing changes for users. Dependabot refreshes the PR every Monday and each refresh runs the full CI (about 43 checks), which fails again the same way.
- **Close without a replacement** — Everything stays on current versions. Unless the config changes (D6d), next Monday's run opens a new group with viem in it and it breaks the same way.

**Recommendation:** Split. Once the current consolidation batches (#832 and the sibling PRs) have merged, open one lead-owned PR with only the tooling updates and a clean lockfile, then close #806 with an evidence comment. Leave viem and the Zama SDK out.

**Why:** The tooling updates have no known problem of their own. Both failures come from viem's version split and from where the coverage plugin landed, and a clean lockfile regeneration fixes the second. The release notes shown for viem 2.58.x list new features (viem/tempo, new chains) and bug fixes. None is labelled a security fix, so the testnet beta gains nothing urgent from moving the signing library now. When viem is upgraded later, it should get its own PR that moves the privacy-pools override at the same time and regenerates THIRD_PARTY.md. Zama/fhEVM belongs to a deferred proof of concept, and dependabot.yml already says that stack must be upgraded together.

**Risk:** Low to medium. prettier 3.10 may reformat files and cause lint churn. vite 8.4 changes the built Pages bundle, so the Pages artifact has to be re-qualified (that is needed after consolidation anyway). The lockfile conflicts with any other PR that touches package-lock.json, so this has to run last in a batch. Coverage thresholds must not be lowered to make it pass.

**Effort after decision:** 1 to 2 fix rounds, about 2 to 4 hours of agent work. Needs 1 to 2 full CI runs, including the Pages, beta and e2e jobs. No external people. Do it after consolidation merges.

**Unverified:** Current check-run results: I did not re-query them, but the head has not changed since the 2026-11-30 diagnosis and main has had no dependency changes since.; Open Dependabot security alerts for viem or any of these packages: the alerts API returned 403.; Whether the full viem release notes (truncated in the PR body) include a security fix.; Whether prettier 3.10.1 reformats existing files.

### D6b — #87: 11 major npm updates, including TypeScript 7 and crypto encoders. 29 checks fail.
PRs: #87

This Dependabot PR bundles 11 major version jumps. Major versions can change behaviour and break code. The largest is TypeScript 5.9 -> 7.0, which the PR body says ships from Microsoft's new native compiler project (typescript-go). It also moves Node type definitions to version 26, while the project and CI run on Node 22. It breaks compilation in two places that handle secure random numbers (a payer-sponsor nonce helper and a CLI test fixture), and 29 checks fail. The earlier reviewer said those spots must not be patched with type casts. The updates to @scure/base (bech32, base58 and base64url encoders, used at runtime by apps/web for invoice-draft links and the Solana sweep, and by the BTC, Solana, Tron and payment-uri packages) are security-relevant. GhostPay already passes explicit length limits and does not use the internal helpers that version 2 removed, so the breaking changes found so far look manageable. The Hardhat and chai updates only affect the deferred confidential-contracts proof of concept. Packages: typescript 5.9.3->7.0.2 (68 workspaces; breaking); @types/node 22.20.5->26.6.11 (66 workspaces; apps/relayer 26.6.5->26.6.11; breaking); @scure/base 1.2.6->2.4.0 (runtime in apps/web and 8 packages; SECURITY-RELEVANT; breaking); @scure/bip32 1.7.0->2.4.0 (key derivation; dev-only in btc-silent-payments tests; breaking); @scure/bip39 1.6.0->2.4.0 (mnemonics; listed as a runtime dependency of external-pools-privacypools but imported only in a test; breaking); hardhat 2.29.2->3.23.0, @nomicfoundation/hardhat-ethers 3.1.3->4.2.3, hardhat-chai-matchers 2.1.2->3.0.0, hardhat-network-helpers 1.1.2->3.0.12, chai 4.5.0->6.3.0 (all dev-only in packages/confidential-contracts); jsdom 30.1.3->31.0.1 (apps/web tests). Lockfile: 64 new package names (esbuild and its platform binaries, 21 native TypeScript binaries, Hardhat 3 internals, tsx) and 181 removed (the Hardhat 2 tree, including legacy elliptic 6.6.1 and native secp256k1 4.0.5). Every pin is still exact. esbuild adds an install script (CI installs with --ignore-scripts). THIRD_PARTY.md was not updated.

**Why it's yours:** The ledger says HOLD and OWNER DECISION. A compiler-generation migration is a project-level decision, not a consolidation fix. It touches every one of the 68 workspaces and code paths that handle secure randomness, and two of the bundles belong to deferred work.

**Options:**
- **Merge after CI** — Not possible without code changes. Compilation fails in CSPRNG-typed code in payer-sponsor and the CLI, and the root lockfile still has TypeScript 5.9.3 alongside 68 nested 7.0.2 installs.
- **Split into separate tracks now** — (a) an @scure 2.x PR for the encoders used in shipped code; (b) TypeScript 7 plus Node types as a migration project; (c) the Hardhat stack, frozen with the deferred confidential PoC. This pulls attention and CI time away from consolidation.
- **Defer (keep held)** — No risk to users. It keeps refreshing on Mondays and each refresh runs a full failing CI. It also takes one of the five open-PR slots Dependabot has for npm.
- **Close as deferred, not for beta** — Code stays on known-good versions. The head SHA stays on record and GitHub keeps refs/pull/87/head. With the D6d config change, Dependabot stops re-proposing the same majors.

**Recommendation:** Close #87 as 'deferred, not for beta', with an evidence comment recording head 8b8103cd and the two compile sites. Keep @types/node on 22.x to match the runtime. Revisit @scure 2.x later as its own small PR with the existing test vectors. TypeScript 7 should be a separately approved migration after beta.

**Why:** Nothing in it is needed for the beta, and none of it is a known security fix (alerts could not be checked). The parts that can break builds, TypeScript 7 and Node 26 types, give the payment client no user benefit. The only shipped-code piece, @scure/base, is a low-risk follow-up on its own. Keeping the PR open costs CI every week with no path to green.

**Risk:** Low. The cost is drifting further behind upstream majors, which makes a later migration larger. If a security advisory later lands only in @scure 2.x, the follow-up PR becomes urgent; the D6d alert check covers that.

**Effort after decision:** Closing takes about 15 minutes for the lead (evidence comment and close, a GitHub write that needs your OK). Optional later @scure 2.x PR: 1 round, about 2 to 3 hours, 1 full CI run. A TypeScript 7 migration is not estimated here: several rounds and post-beta. No external people.

**Unverified:** Whether Hardhat 3 and chai 6 work with @fhevm/hardhat-plugin 0.4.2 and @types/chai 4.3.20.; Whether the @scure/bip39 2.x wordlist import path used in external-pools-privacypools tests still resolves.; How much work a TypeScript 7 migration needs.; Exactly how Dependabot behaves after a grouped PR is closed (whether it re-proposes the same versions).; Open Dependabot alerts: the API returned 403.

### D6c — #492: GitHub Actions updates. A harmless Python setup update is bundled with two actions that handle secrets.
PRs: #492

This PR swaps 7 pinned versions in 5 workflow files. Three swaps update the Python setup step used by the contract security analyzers (Slither, Echidna, Mythril). The analyzer output on this PR is byte-for-byte identical to main's. The PR's only failing check, Mythril, fails on main too, with the same 11 findings (8 Low, 3 Medium). The other four swaps are in the two paid AI-agent workflows. One updates the Codex step that receives the OpenAI API key; the other updates the step that opens PRs with a GitHub write token. PR CI skips those steps, so it has not tested them. Every pin is a full 40-character commit SHA with a version comment, as CLAUDE.md requires. The Codex comment still reads '# v1' rather than '# v1.14'. It passes scripts/check-actions-pinned.sh, which only requires '# v<digit>', but it does not name the exact version. Updates: actions/setup-python 6.3.0->7.1.0 (major; ci.yml, contract-analysis.yml, nightly.yml; GhostPay passes only python-version 3.12, and the pip-install input that v7 removed is not used anywhere); openai/codex-action 1.13->1.14 (ghostpay-codex-cloud.yml, ghostpay-parallel-review.yml; release notes cite stronger Linux runner privilege isolation and API-proxy credential handling); peter-evans/create-pull-request 7.0.11->8.1.3 (major; same two workflows).

**Why it's yours:** The ledger lists it as OWNER DECISION because the upstream SHAs could not be verified from the session. Four of the seven swaps hand your OpenAI key and GitHub write token to new third-party code, inside workflows that cost money on a schedule: daily at 08:37 UTC (codex-cloud) and twice daily at 10:43 and 22:43 UTC (parallel-review). Whether those paid workflows should keep running is your call, and it may tie in with the CI-capacity decision.

**Options:**
- **Merge whole after CI** — Takes all 7 swaps. The Python part is proven safe. The paid-workflow steps stay untested until their next scheduled run, and the code that receives your secrets moves to upstream SHAs nobody has checked.
- **Split: land the 3 setup-python swaps now and tie the 4 paid-workflow swaps to your decision on those workflows** — The analyzer jobs get the Python update with evidence that nothing changed. If you keep the paid workflows, the Codex and create-pull-request swaps follow in a second small PR after the SHAs are checked against their tags, with exact version comments (# v1.14, # v8.1.3) and one manual test run. If you pause the workflows, those swaps are dropped. #492 is then closed with evidence.
- **Defer (keep held)** — Nothing changes. It refreshes weekly, and each refresh runs the full CI, including the roughly 50-minute Mythril job.
- **Close** — Stays on setup-python 6.3.0, codex-action 1.13 and create-pull-request 7. Dependabot proposes newer versions later.

**Recommendation:** Split. The lead lands the three setup-python swaps after checking that SHA 6d4fd22b20465ccc0f7354476588e8df7c9ca0e0 is the actions/setup-python v7.1.0 tag commit. Handle the Codex and create-pull-request swaps together with your yes or no on keeping the paid AI workflows: if yes, take them (codex-action 1.14 is a credential-handling hardening update); if no, drop them.

**Why:** Two previous reviews already separated the safe part (setup-python, with identical analyzer output) from the part that touches secrets and paid runs. Splitting gets the safe update in without approving new code that handles secrets nobody has tested. Open PR #212, which the ledger assigns to batch-merge under W-F, widens Dependabot to the composite actions under .github/actions/*. After it merges, Dependabot will recompute this actions group anyway, so closing #492 once it is split loses nothing.

**Risk:** Low for setup-python: only python-version is used, and the analyzer output was shown to be identical. Medium for the paid pins if they are merged unchecked, because new upstream code receives the OpenAI key and GitHub write token, and create-pull-request 8 is a major release. A manual test run of the paid workflow costs OpenAI API money.

**Effort after decision:** setup-python split: about 1 hour of agent work, 1 full CI run including the contract-analysis workflow (Mythril runs about 50 minutes), plus an SHA-to-tag check from a session with GitHub read access to actions/setup-python. Paid pins, only if kept: about 1 hour plus one manual workflow_dispatch run, which needs your approval because it spends API credit. No external people.

**Unverified:** Whether the three new SHAs (6d4fd22b..., 306c6a19..., 3ffccacd...) are the commits for the upstream v7.1.0, v1.14 and v8.1.3 tags. I did not query the upstream repos.; Whether the paid workflows are currently enabled, and whether their OpenAI and GitHub secrets are set.; Behaviour of create-pull-request v8 in these workflows: PR CI skips those steps.

### D6d — Dependabot alerts cannot be read here, and the config keeps producing failing bundles
PRs: #87, #806, #492

Security alerts are GitHub's warnings about known vulnerabilities in your dependencies. This session cannot see them: the API returned 403 'Resource not accessible by integration'. So whether any are open is unverified, and only you, as repo admin, can look in GitHub under Security > Dependabot. Separately, dependabot.yml groups every npm update into one minor/patch PR and one major PR every Monday. One problem package (viem, or the deferred Zama stack) therefore blocks a dozen harmless updates, and each Monday refresh runs a full CI on all three PRs, most of which fails.

**Why it's yours:** Only an admin can view the alerts. Choosing which dependencies are tracked or ignored, and how often, is a supply-chain policy decision that also affects CI capacity.

**Options:**
- **Keep the config as is** — Weekly refreshes continue, and #806-style failures come back every week as long as viem stays in the group.
- **Narrow config change** — Put viem (and ox) in its own group. Ignore @zama-fhe/sdk and @fhevm/* (deferred stack), the Hardhat and chai majors (deferred PoC), @types/node majors above 22, and TypeScript majors until a migration is approved. Optionally move npm updates from weekly to monthly to save CI. Dependabot security updates are a separate mechanism from this version-update schedule.
- **Turn off version updates and rely on alerts only** — Least CI load, but versions drift and alert coverage depends on settings that are unverified.

**Recommendation:** Check the Dependabot alerts page once yourself (about 5 minutes). Approve the narrow config change and stack it on #212's dependabot.yml edit so the two do not conflict. Monthly for npm is optional: choose it if you pick the lower-CI-capacity option elsewhere.

**Why:** It ends the weekly failing CI runs, keeps the deferred stacks out of the update stream as the stop-work rules require, and keeps @types/node in line with the Node 22 runtime. An alert check is the only way to know whether any of the deferred majors (D6b) or the held viem update (D6a) is actually urgent.

**Risk:** Low. If an ignore rule is too broad, a useful update could be missed. The alert check covers security-driven cases, as long as security updates are enabled (unverified).

**Effort after decision:** You: about 5 minutes to read the alert page and report any open alerts. Agent: about 1 hour for one small dependabot.yml PR stacked on #212, plus 1 CI run (the action-pin and secret scans). No external people.

**Unverified:** Whether any Dependabot or security alerts are open.; Whether Dependabot security updates (as distinct from version updates) are enabled for this repo.


## G7: test infrastructure and records (#783, #790, #665, #787, #380)

### D7a — Device, OS and browser compatibility lab: merge #790 (which already contains #783)?
PRs: #783, #790

These two PRs add a 'compatibility lab' for trying GhostPay on many browsers and devices: Python scripts, a small local test web server, a QA check page, a test checklist and a ranked list of targets (Windows, Mac, phones, tablets, TVs, older browsers). #790 is the repaired version of #783. It contains all of #783, plus fixes for the five code-scanning (CodeQL) warnings in the test server, the missing version comments on its CI actions and 10 new tests. It also adds a GitHub workflow that builds the app once and opens it in real Safari and Chrome on a Mac and in Edge, Chrome and Firefox on Windows. No current workflow tests the web app in real Safari or Edge. It touches no app code and no payment code, and its checklist covers only core flows (backup/restore, invoices, wallet review, protection against paying twice from two tabs). None of the ten stopped products is involved.

**Why it's yours:** It adds a new CI workflow that runs on Mac and Windows machines, so your CI-capacity choice applies to it. It also adds a Python tool area outside the npm lockfile (Python Playwright is installed with pip), a test server that can be opened to a local network, and QA targets beyond today's scope (TVs, legacy browsers, 32-bit Windows). The 2026-12-03 ledger parks both PRs as 'OWNER DECISION: device compatibility lab tooling', so the lead will not merge them without you.

**Options:**
- **A. Merge #790 after one short finishing round, and close #783 as carried in #790** — GhostPay gets its first automated Safari, Edge, macOS and Windows smoke results. RELEASE_READINESS_20261126 lists these as 'Not run'. The Mac and Windows jobs run only when lab files change or someone starts them by hand, so the everyday CI load is close to zero. Physical phones, tablets and TVs still need a person with the devices later.
- **B. Merge only the lab tooling and drop the hosted workflow (manual use only)** — No extra CI load. Anyone can still run the lab on their own machine, but no Safari or Edge results are produced automatically.
- **C. Archive both: close without merging and keep the branches** — No new tooling and no new CI. Safari, Edge and device testing stays a manual task with no tool behind it. The branches can still be recovered later.

**Recommendation:** Option A. Merge #790 after one finishing round and close #783 as superseded by #790. If you pick the most conservative of the three CI-capacity options, still merge it, but make the workflow manual-only by removing its pull_request trigger (a one-line change).

**Why:** Untested real Safari and Edge is a known release gap for a browser-only client, and this tool targets it directly with core-only checks. The tooling uses the Python standard library (Python Playwright is optional), serves on 127.0.0.1 by default and refuses a network address unless a TLS certificate is supplied. The #790 description reports 37/37 checks passing on head c3602a9c, CodeQL showing 'No new alerts in code changed by this pull request', and 5/5 desktop-browser jobs passing (author-reported, 2026-11-29). It does not duplicate #843, which runs the Playwright Firefox and WebKit engines on Linux.

**Risk:** Low. (1) A review comment on #790 (2026-11-29) found a non-blocking issue: in bundled mode the server reads the build twice, so a rebuild between the two reads can make the recorded build digest differ from the files actually served. This affects evidence accuracy, not security. (2) The workflow name 'Native browser compatibility' is easy to confuse with #843's 'Native browser qualification'. (3) The workflow has no concurrency group, so stale runs are not cancelled. (4) No physical-device result exists yet; all device rows are still pending.

**Effort after decision:** One finishing round, about 1.5 to 2 hours of agent work. Rebase on main and replace the conflicting 80-line ACTIVE_WORK.md entry with a short one. Fix the bundled-digest issue (pass the expected digest into make_server) and add a regression test, for 11 Python tests. Run those tests in the workflow on a cheap Linux job. Add a concurrency/cancel-in-progress group. Rename the workflow. Add Python Playwright to THIRD_PARTY.md's 'Tools installed outside npm' line. Then run one full CI, CodeQL and the five Mac/Windows jobs on the exact head. No external people are needed to merge. Physical-device rows need a human with devices later (optional).

**Unverified:** Whether the 37/37 result still holds after rebasing onto current main (09af80e3 or later); it needs a fresh run.; Whether Mac runner concurrency limits for this account would queue other jobs when the lab runs. The repo is public, so standard hosted minutes are free, but the concurrency limits were not checked.; Hosted check-run state of #783 and #790 was not read directly (outside the allowed endpoints); it is taken from the #790 description.

### D7b — W5 independent payment-state verifier (#665): merge with or without ~16 MB of raw run logs?
PRs: #665

#665 adds an independent 'black-box' checker. It builds the real, unchanged GhostPay web app, opens it in Chromium with a fake wallet and a fake blockchain, and deliberately causes trouble (wallet hangs, page reloads, RPC outages, chain reorganisations, two tabs at once). It then checks that GhostPay never shows a payment as done when it isn't and never lets you pay twice. Its recorded runs found no rule violations, and it routed a few low-to-medium findings to other workers. The problem is size. Besides about 30 small code, documentation and summary files (~358 KB), it commits 11 raw machine-generated result files (run.json) totalling 16.3 MB and about 456,000 lines. Normal CI never runs this checker.

**Why it's yours:** Anything merged into main stays in git history permanently, and your preservation rule rules out rewriting history to remove it. Adding 16 MB of generated logs is therefore an irreversible repository-size choice. It is also a scope question: does an independent verifier that CI does not run belong in main? The ledger marks it 'OWNER DECISION: independent verifier harness + ~460k lines of run evidence'.

**Options:**
- **A. Merge a trimmed version and keep the raw logs on the preserved #665 branch** — The trimmed version has the checker code, the safety model, README, HANDOFF and the per-run SUMMARY.md files (about 30 files, ~358 KB). The raw run.json files stay on the #665 branch, linked by exact commit 429dc6e4, and the smoke scenarios are rerun on current main first. Main gets a reusable checker with readable results, the raw logs stay one click away and are never lost, and the repository grows by under 0.4 MB.
- **B. Merge as-is (all 42 files, +462,498 lines)** — Every checkout grows by 16.3 MB (main's files total about 62 MB, so roughly 26% more), and the compressed clone grows by about 0.65 MB. The 462k-line PR is too large for GitHub to display usefully, and the results describe main 0934ea09, not today's main.
- **C. Archive: close without merging and keep the branch** — No size cost. The only end-to-end checker for interrupted payments and reconciliation stays off main and will drift until nobody can run it.

**Recommendation:** Option A. Merge a trimmed version and keep the raw run.json evidence on the preserved #665 branch, linked by commit.

**Why:** Truthful payment status (pending/confirmed/unknown) and protection against paying twice are core functionality that STOP_WORK says to keep. The checker tests the unmodified build, imports no production modules, adds no dependencies and stays on loopback (127.0.0.1) only. Trimming keeps nearly all of the value at about 2% of the size, and the preservation rule already keeps the raw evidence on the branch. #665 also merges with no conflicts and is only 3 commits behind main.

**Risk:** Low to medium. (1) The checker reads on-screen text, so wording changes in the app can break it or give stale results, and because it is not in CI nobody is alerted. (2) Its '54/54 self-tests pass' is reported by the author; a reviewer on 2026-11-29 could not run it because dependencies were missing in that environment. (3) Merging records findings, not fixes. F1 (a 'wallet request failed' message after a click that sent nothing), F2/SA8 (a manual link to a reserved invoice is accepted, so two payments show as linked), F3 (only partly closed per the 2026-11-30 comment) and A1 (no payer-side reorg rule) still need their own owners.

**Effort after decision:** About 2 to 3 hours of agent work in one or two rounds. Build the trimmed branch from #665 head 429dc6e4: drop results/*/run.json and point README, HANDOFF and SUMMARY at permalinks on that commit. Run `node --test verification/independent-beta/harness/selftest.test.mjs` and one named payer and seller smoke run against current main (Chromium is available at /opt/pw-browsers in this container), and commit only the new SUMMARY.md files. Then run ordinary CI on the exact head. A second round is needed only if UI wording drift breaks the checker. No external people. A manual-only CI job is optional; skip it under the conservative CI-capacity option.

**Unverified:** Whether the checker still runs against current main (09af80e3, or later after #832) without selector changes.; The 54/54 self-test pass is author-reported; no independent execution was found.; Whether F1, F2/SA8 and A1 are already assigned to an active owner in another group.

### D7c — #787 'final completion record + verifier carried from #665': close as superseded?
PRs: #787, #665

#787 was opened after you asked to 'merge any unmerged work'. It contains two things. The first is a copy of #665's verifier: 36 of the 37 shared files are byte-for-byte identical, only HANDOFF.md differs, and #665 has 4 more files. It also carries the same ~15 MB of raw logs. The second is a 179-line 'completion record' dated 2026-11-27, which is now out of date. It says #665 was 'merged with this record' (it was not). It lists IDLE-M1 as an open owner decision, but main records it as closed by your acceptance on 2026-11-27. It gives week-old '98% / 70%' completion estimates. Its list of things never tested is already in docs/engineering/RELEASE_READINESS_20261126.md.

**Why it's yours:** You triggered this PR ('merge any unmerged work'), so closing it overrides an owner-requested merge. The ledger marks it 'OWNER DECISION: verifier harness + completion record (overlaps #665)'. It also cannot merge cleanly because of an ACTIVE_WORK.md conflict.

**Options:**
- **A. Close as superseded and keep the branch** — The verifier is covered by #665 (decision D7b), and the record is covered by RELEASE_READINESS_20261126 and the 2026-12-03 ledger. Nothing unique to the codebase is lost, the branch keeps the dated record, and there is one fewer conflicting PR.
- **B. Keep the completion record as a dated historical doc with the reviewer's three corrections, then close** — About an hour of work. Main gains a second history document that newer records already cover.
- **C. Merge as-is** — Brings stale and incorrect claims into main plus a duplicate 15 MB of evidence, and needs a conflict fix. Not advisable.

**Recommendation:** Option A. Close #787 as superseded and keep its branch untouched.

**Why:** A direct comparison shows #787 adds no verifier content that #665 lacks. Its only unique document is dated and contradicts current main on #665's merge status and IDLE-M1. Closing a PR does not delete its branch, so the preservation rule is respected.

**Risk:** Very low. A future reader might want the 2026-11-27 narrative, but the PR and branch stay readable.

**Effort after decision:** About 15 minutes for the lead: close with an evidence comment citing the 36/37 identical-file comparison and the stale claims, then update the ledger row. No CI and no external people.

### D7d — #380 old 'authoritative consolidation ledger' PR: close as superseded by the 2026-12-03 ledger?
PRs: #380

#380 is an old 'authoritative ledger' PR from 2026-11-21. Earlier automated coordinators kept adding commits to it until 2026-11-29. It adds 185 documentation files under docs/consolidation/autonomous-20261121/, 32 MB in total, including 22 compressed evidence archives (.tar.gz/.tar.xz, about 20.6 MB). It also records an incident in which a coordinator took an expired integration lock and made five merges before stopping. The new 2026-12-03 ledger replaces it as the current record and classifies it as 'docs-obsolete'. The PR is still busy, though: it has about 400 comments, and your external saved worker loops ('GHOSTPAY HANDOFF LOOP', 'Shielded cycle', 'Feature H…') still post status there almost every hour, most recently at 2026-12-03 07:16 UTC.

**Why it's yours:** Merging would permanently add about 20 MB of already-compressed archives, roughly a fifth more than the repository's current ~98 MB on GitHub. Closing changes the place your external saved worker tasks report to, and only you can edit those tasks. The ledger marks it 'OWNER DECISION'.

**Options:**
- **A. Close without merging as superseded by the 2026-12-03 ledger, and keep the branch and all comments** — Also add one pointer line in the new ledger to head 7eac1a68, and optionally point the worker loops at a dedicated tracking issue. The open-PR queue shrinks and nothing is deleted. GitHub still accepts comments on a closed PR, so the loops keep working even if you don't move them.
- **B. Keep it open as a never-merge log, retitled '[LOG – DO NOT MERGE]'** — The loops are untouched, but one draft PR stays open permanently, every consolidation pass has to skip it, and its conflicts are never resolved.
- **C. Merge** — Every checkout grows by 32 MB and history by about 20 MB or more of archives that can't be compressed further. There are two merge conflicts (ACTIVE_WORK.md and docs/handoffs/GHOSTPAY_MASTER_COMPLETION_LEDGER.md), and the content is a 445-branch snapshot from 2026-11-21 that is long out of date.

**Recommendation:** Option A. Close #380 without merging, keep the branch, add a one-line pointer in PR_CONSOLIDATION_LEDGER_20261203.md, and optionally move the external loops to a dedicated issue.

**Why:** Its job as the current record is done by the 2026-12-03 ledger. Its evidence stays recoverable on the branch (closing deletes nothing, as the preservation rule requires). Binary archives cannot be reviewed in a PR and would permanently enlarge every clone. Closing still allows comments, so the external loops are not cut off.

**Risk:** Low. It is unverified whether the external loops check whether the PR is open or closed. If they treat 'closed' as a stop signal or try to reopen it, their behaviour changes, so check the first loop comment after closing. The record of the 2026-11-21 lock exception stays on the branch and in the PR.

**Effort after decision:** About 15 to 30 minutes for the lead: close with an evidence comment and add the pointer line to the ledger. No CI and no external people. Optional step only you can do: update the saved worker tasks (outside GitHub) to post to a new tracking issue.

**Unverified:** Whether the external saved worker loops check #380's open or closed state.; Whether every individual row of #380's master-ledger change is recorded elsewhere; the branch keeps it either way.


## G8: release and service holds (#778 payments-disabled Pages demo / ADR-0029; #653 optional light-indexer service)

### D8a — Publish one payments-disabled demo of GhostPay at the existing GitHub Pages address? (#778, accepts ADR-0029 for one release)
PRs: #778, #776

GitHub Pages is GitHub's free hosting for static websites. A payments-disabled Pages release would put the lean GhostPay web app, with the new feature-guide homepage from #776, on the public web at https://djshellshoxxx.github.io/GhostPay/. It is built without any contract deployment list, so no chain can send, scan or sweep. Visitors could only create keys, back them up and exchange invoices, and a banner says it is a demo. Today the accepted hosting rule (ADR-0015) forbids any public instance. ADR-0029, the proposed exception for a static Pages demo, is still marked 'Proposed'. #778 is a docs-only change (3 files, +12/-6) that marks ADR-0029 'Accepted (2026-11-28, djshellshoxxx)' for exactly one payments-disabled release and updates the owner checklist.

**Why it's yours:** Several things make this your call alone. ADR-0015 and ADR-0029 both say only the owner can accept public hosting, through a reviewed PR. docs/pages/README.md says the hosting steps are owner-only: Pages settings, restricting the github-pages environment to main, and running the deploy. The PR says you gave a go-ahead on 2026-11-28, but its own ACTIVE_WORK entry names 'Worker: Codex', and the repo cannot show that you personally decided this. Approving would create the project's first public instance and would knowingly accept the shared-origin risk (GP-PAGES-01) for that release. The consolidation ledger therefore lists it as 'OWNER DECISION: ADR-0029 payments-disabled Pages release'.

**Options:**
- **A. Approve the demo, but publish only after the consolidation gates; refresh #778 first** — ADR-0029 becomes Accepted for one payments-disabled release. Before merging, the lead updates #778's text in four ways. (1) The acceptance date becomes the day you decide. (2) It points to the PR that actually lands the homepage: the ledger folds #776 into the W-D core consolidation #818, while #778's checklist step 6 says to merge #776 itself. (3) It requires the core-privacy-retention and stopped-product-dormancy gate (#815/#820, W-D) to pass on the commit being deployed, as AGENTS.md and the stop-work order require before any release. (4) It fixes the ADR-0015 entry in ADR-LOG.md, which #778 does not touch and which still says 'Until the owner accepts it, this entry governs'. Once main CI is green on that exact commit, you run the Pages workflow yourself. Result: one public demo URL where no funds can move and the shared-origin warning is shown.
- **B. Approve #778 as written and publish soon** — Fastest path: #778 is docs-only and GitHub reports it mergeable (clean). Downsides: it names #776 as a standalone merge even though the ledger routes #776 through #818. It carries a 2026-11-28 date. Nothing in it makes the publish wait for the core privacy-retention and dormancy verification the stop-work order requires before a release. The build script does run the stopped-product exclusion check (verify-release-exclusions.mjs), but it does not run the separate core-privacy-retention check.
- **C. Require a dedicated web address (custom domain or a separate GitHub organization) before any publication** — Removes the shared-origin risk: on the shared djshellshoxxx.github.io address, the more than 15 other Pages sites on your account can read GhostPay's browser storage and script its pages. You would have to buy and configure a domain and DNS, or create an organization. The agent work is small: rewrite the ADR text and set GHOSTPAY_PAGES_ORIGIN. The demo is delayed. ADR-0029 already requires a dedicated address before testnet payments can be enabled, so this work would be needed later anyway if payments are ever turned on.
- **D. Not now: leave ADR-0029 Proposed and hold or close #778** — No public site, and ADR-0015 keeps governing. The homepage source (#776) still merges through #818 as ordinary code, so nothing is lost. This item comes back after consolidation. No work is needed.

**Recommendation:** Option A: approve one payments-disabled demo in principle, but sequence it after consolidation. First refresh #778's text, merge it only after #818 (which carries #776) and the privacy-retention/dormancy gate (#815/#820) are on main with green CI, and then run the Pages deploy yourself. Agents never run the deploy.

**Why:** Payments are disabled by construction. On main, build-pages.sh labels a build with no manifest as 'Demonstration build. Payments are disabled on every chain' and records paymentsEnabledChainIds: []. It refuses to enable payments on the shared origin unless GHOSTPAY_PAGES_ALLOW_SHARED_ORIGIN=testnet is set, and it runs verify-release-exclusions.mjs for the ten stopped products before writing the release evidence. The decision itself is therefore low-risk, and it lets the homepage work finish. Only the timing and wording of #778 need fixing: AGENTS.md says to 'document and verify core privacy retention and excluded-product dormancy separately before release', and #776 is no longer a standalone merge. Option C is safer, but it costs you domain or organization setup for a demo where no funds can move.

**Risk:** The main risk is visibility: unaudited software gets its first public URL. Shared origin: any of the account's other Pages sites, or anyone who compromises one, can read the demo's storage and script it. That matters because the demo lets visitors create and back up keys. The banner tells them to use it only for testing and never to load keys that hold real funds. GitHub Pages cannot send security headers, so there is no clickjacking protection or nosniff. ADR-0015 gates 2 to 4 remain open: signed and reproducible releases, a smoke-tested testnet deployment, and the owner's legal decisions on terms, privacy notice and sanctions. ADR-0029 as drafted treats them as not needed for a payments-disabled demo, and accepting it confirms that reading. The decision also covers only this one release; any later publication needs a new owner decision.

**Effort after decision:** Option A has three parts. (1) One small docs fix round on #778, about 0.5 to 1 hour of agent work, plus normal PR CI. (2) Merge after #818 and #815/#820 land and main CI is green on the exact commit; this waits on W-D, not on new work. (3) Your own steps, about 30 minutes: Settings > Environments > github-pages limited to main, then Actions > Pages > Run workflow on main with deploy ticked. That is one extra full Pages release-gate run of CI minutes. Afterwards an agent checks pages-evidence.json (release true, sharedOrigin true, paymentsEnabledChainIds [], status DEMO) and the smoke job, about 0.5 hour, read-only. No outside people are needed. Option D takes no effort. Option C adds your domain or organization setup plus about 1 hour of agent docs work.

**Unverified:** Whether you personally gave the 2026-11-28 go-ahead that #778 records (the PR's ACTIVE_WORK entry names a Codex worker); Whether any GhostPay Pages site is currently live at https://djshellshoxxx.github.io/GhostPay/ (a #776 comment mentions a 'prior deployed commit'; the repo's docs record no deployment); Whether hosted CI passed on #776's current head 420961dd (its PR body says hosted checks for that head were pending; a later comment cites a release checkpoint); Whether #815/#820 will land before #818, and the exact PR that will carry the #776 homepage onto main

### D8b — Optional light-indexer server (#653): archive, keep on hold, or merge?
PRs: #653

To find incoming payments, the app downloads public 'announcement' records from the blockchain and checks each one locally with your viewing key. Normally it gets them from a blockchain gateway (an RPC provider). An indexer is a separate web server with its own database that pre-collects just those records so scanning is faster. #653 adds such a server as a new package, packages/light-indexer: a Node + SQLite HTTP service exposing /v1/logs, about 3,100 lines in 34 files, intended to be self-run. It does not change the app. Main already has an opt-in Settings field where a user can enter a third-party indexer URL. On 2026-11-25 an owner-scope review put #653 on hold because the beta is a static website with no GhostPay backend, relayer or database, and the stop-work order forbids starting new hosted privacy-service programs.

**Why it's yours:** Only you can widen scope. The hold comment on #653 (2026-11-25) says not to continue, integrate, enable or deploy it 'absent explicit owner authorization of the scope'. AGENTS.md says not to 'add hosted dependencies' or start 'new hosted privacy-service programs'. docs/product/PRIVACY_PAYMENT_BETA.md recommends deferring the 'optional indexer service' from beta, labelled as a recommendation rather than an owner order. Spec docs/specs/ideas/05-private-rpc-padded-queries.md already rejects a GhostPay-operated /v1/logs indexer. The PR's own ADR-0030 declares itself 'Accepted', so merging it would record an architecture decision you never made. That ADR number also collides with #720, whose router entry point is titled 'ADR-0030' in the ledger.

**Options:**
- **A. Archive: close #653 as deferred beyond beta and keep the branch** — The PR leaves the open list and stops causing churn: it already has six 'Merge origin/main' commits. The branch claude/serene-hawking-kjd54q and head 2021b0b4 are preserved, with an archival comment stating the reason and the head. It can be reopened later with a new owner decision. No CI cost. The app's existing opt-in indexer setting and normal RPC scanning are unaffected.
- **B. Keep on hold (status quo)** — No work now. It stays open and comes up in every consolidation pass. It drifts further from main: a test merge with main today conflicts in docs/ai/ACTIVE_WORK.md, and its ADR number now collides with #720.
- **C. Merge as dormant reference code that operators run themselves** — You would have to explicitly override the no-new-hosted-service and no-hosted-dependency rules for this package. The lead would then rebase it, renumber its ADR, regenerate the package map, add a THIRD_PARTY.md row (the PR notes it lacks one), obtain the independent review it never had, and add it to the CI anvil lane, which costs more CI minutes on every PR. It adds a server and database to a repo whose beta is static-only, plus ongoing maintenance. It relies on node:sqlite, which is experimental in Node 22.
- **D. Keep only the docs (API contract and 'who learns what' table) and archive the server** — Those docs could describe what a third-party indexer learns when a user turns on the existing Settings option. They are written about the reference server, so they would need rewriting: 1 to 2 fix rounds. Main already has indexer disclosure text in the app (scanPrivacy.disclosure.indexer, scan.done.indexerCaveat), so the benefit now is small.

**Recommendation:** Option A: archive #653 as deferred beyond beta. Close it with an evidence comment recording head 2021b0b4c72ea8a16b6c14bd21a03d27ee82b5df, keep the branch, and update the ledger row.

**Why:** It falls outside your beta definition: a static client with no hosted privacy services or hosted dependencies. Your product doc recommends deferring it, the private-scanning spec already rejected a GhostPay-operated indexer, and it has no independent review. Privacy: the server never receives keys, but whoever runs it sees each user's IP address, when they scan and how far they have scanned. It can also silently hold back announcements, and the app cannot detect that: payments would be missed, and the PR's own threat model rates integrity as 'unverified'. If GhostPay ever ran one, GhostPay would become an observer of users' scanning, which conflicts with 'no identifying telemetry'. Archiving fits how the stop-work pass handled single-purpose out-of-scope PRs: closed, head recorded, branch preserved. It also removes a recurring consolidation item and avoids adding CI load.

**Risk:** Low. No source is lost, because the branch and head stay. Self-hosters get no reference server for the existing indexer setting until it is revived. A revival later would need a rebase, a new ADR number and an independent review. No core payment, privacy or recovery behavior depends on #653: the PR states the app does not import it, and source inspection agrees.

**Effort after decision:** Option A: about 15 to 30 minutes of agent work. Post an archival comment (reason plus exact head), close the PR, and update the ledger row. This is a GitHub write, so it needs your go-ahead in the continuation prompt. No CI and no outside people. Option B: none. Option C: about 2 to 3 fix rounds (4 to 8 hours of agent work) plus full CI including the anvil lane, an independent reviewer, and a permanent CI cost on every PR. Option D: 1 to 2 docs rounds (about 1 to 2 hours) plus normal CI.

**Unverified:** Whether the hosted CI log actually shows the light-indexer anvil tests ran (the PR author inferred it from the workflow and could not read the log); Whether package-lock.json and the package map stay consistent after a rebase on current main (git merges them textually; npm consistency not checked); Whether any public third-party /v1/logs indexer exists that users could point the existing Settings option at; Whether the Settings indexer option renders in the lean Pages build at runtime (source inspection shows ScanPrivacySection rendered unconditionally in Settings.tsx; no runtime check)


## G9: PR #843, native Firefox/WebKit qualification lane (W-F, head 1603a6a5)

### D9a — PR #843: what to do with the Firefox/WebKit test lane while Firefox keeps crashing
PRs: #843, #613, #569, #373, #835

PR #843 adds an extra automated test run that opens the GhostPay web app in real Firefox and real WebKit (the engine behind Safari and every iPhone browser). Today the app is only tested automatically in Chrome's engine. WebKit passed in the earlier runs of this lane. Firefox has crashed partway through ('Page crashed') in every run seen so far, across five test files. The evidence points to a crash inside the test tool's own Firefox build rather than a GhostPay bug: the crashes are segmentation faults (signal 11) inside the browser, not an app error or an out-of-memory kill, and an earlier worker matched them to a known Playwright Firefox defect whose fix is only in the unreleased 1.66 line. The PR also carries three small unrelated fixes that are now stuck behind the hold: a help-tooltip fix that stops buttons from jumping under the mouse (misclick risk), a stronger 'never follow a redirect' privacy test, and two test-robustness tweaks.

**Why it's yours:** The lead's recorded rule for #843 is 'not merged until green on its exact head, no quarantine'. The Firefox crash cannot be fixed inside GhostPay because it is waiting on an upstream Playwright release. The lane can only move if someone narrows what it tests (for example, leave Firefox out for now) or accepts a job that is known to fail. Narrowing browser coverage affects the release goal in docs/product/PRIVACY_PAYMENT_BETA.md ('supported browser engines are exercised'), and the lane adds load to CI that is already saturated. Both of those are scope and budget calls for you.

**Options:**
- **A. Keep #843 held as it is until a stable Playwright release fixes Firefox** — No CI cost now. Main gets no Firefox or WebKit coverage for an unknown time: Playwright 1.66 is still alpha as of 2026-12-03. The tooltip fix and the redirect-test improvements stay stuck unless they are split out anyway. The branch drifts and will need a rebase later.
- **B. Split out the three small fixes into their own PR, land the lane with WebKit only, and add Firefox back once Playwright 1.66 is stable (recommended)** — Safari-engine coverage starts protecting main soon, and the three fixes stop waiting on Firefox. Firefox, which is also the engine Tor Browser is built on, stays untested in automation and must not be described as supported. Before merging, the lane needs one green WebKit run on the exact PR head. Adding Firefox back becomes a tracked follow-up that depends on a Playwright upgrade.
- **C. Merge with Firefox allowed to fail (continue-on-error, or not a required check)** — Main stays green, but every run spends two heavy Firefox jobs producing crashes everyone already knows about. A real Firefox regression would be hidden in that noise. This goes against the lead's 'no quarantine' rule and the PR author's explicit choice not to quarantine.
- **D. Merge as it is** — The PR body itself says this turns main red. Every push to main that touches the web app would show a red X until Playwright is fixed, which teaches everyone to ignore red. This is also the highest CI cost: four jobs per run.
- **E. Drop the native lane: close #843 with evidence and keep the branch, salvaging only the small fixes** — No extra CI cost ever. GhostPay stays tested only in Chrome's engine, apart from the existing mobile lane's WebKit device-layout tests. Meeting the release goal of exercising the supported engines would then need manual testing or reopening this work later.

**Recommendation:** Option B: split out the small fixes, land a WebKit-only lane now, and add Firefox back after a stable Playwright release that contains the upstream fix.

**Why:** The crash is a browser or test-tool defect outside GhostPay's control, so waiting on it should not also block WebKit coverage and three unrelated fixes. WebKit was green in the source run (#373, run 44885795475). For a phone-heavy payment app, WebKit is the most valuable engine gap to close. Option B keeps the lead's 'green on the exact head, no quarantine' rule intact: nothing known to fail gets merged, and Firefox is left out explicitly with a written reason in apps/web/DEVIATIONS.md. It also halves the lane's CI cost. The lane is release-qualification work, which the stop-work directive allows, and it already excludes the archived GhostPOS (F09) test.

**Risk:** WebKit has never run on #843's exact head. Main pins Playwright 1.64.1, and the green WebKit run used 1.65.1 on older app code, so new WebKit failures may need an extra fix round. Leaving Firefox out removes automated coverage of the engine Tor Browser uses, which matters because Tor compatibility is a protected shared-core item. If nobody tracks the follow-up, the 'temporary' exclusion can quietly become permanent. As written, the workflow cannot run on a pull request at all: it has no pull_request trigger, and GitHub only allows manual runs of workflows that already exist on main. So the 'green on exact head' gate needs the small trigger change described in D9b.

**Effort after decision:** About 1 to 2 fix rounds, roughly 2 to 4 hours of agent work. (1) A small split PR with the ContextHelp tooltip fix, the redirect fixture and its test, and the idle-session and contextual-help spec tweaks, run through normal PR CI. Its changed network-isolation test has not run anywhere yet. (2) Edit #843 to a WebKit-only matrix, add a pull-request trigger limited to the lane's own files, and update apps/web/DEVIATIONS.md. That needs one native CI run (2 jobs, up to 40 minutes each) plus normal PR CI. No external people are needed. Later: one Playwright upgrade PR (a dev dependency with an exact pin; all e2e lanes rerun) once 1.66 is stable, then one Firefox run. When that happens depends on Playwright's release.

**Unverified:** Whether #843's exact head crashes in Firefox. The lane has never run on this head because the workflow has no PR trigger. The crash evidence comes from #373 and #569 runs on Playwright 1.65.1 / Firefox 159, while #843 uses main's 1.64.1.; Root cause. It has not been diagnosed in this repo beyond matching the upstream Playwright report. A GhostPay page pattern that triggers the browser defect is not ruled out, but a renderer segfault is by nature a browser-side crash.; Memory or out-of-memory as the cause. No out-of-memory evidence was found: signal 11 is a segfault, not an out-of-memory kill. Not formally ruled out.; Whether Playwright 1.65.2 (stable since 2026-12-01) contains the upstream fix #43982. The earlier worker said the fix is in the 1.66 line.; Whether WebKit is still green on current main code with Playwright 1.64.1.; Which check makes GitHub report #843's mergeable_state as 'unstable'.; That GitHub only allows workflow_dispatch for workflow files already on the default branch. This is GitHub's documented behavior, not tested in this repo.; Whether branch protection would treat this new workflow as a required check.

### D9b — How often the native browser lane should run, given saturated CI capacity
PRs: #843

Each run of this lane starts a separate cloud machine for every engine and build profile. Each machine installs the browser, builds the whole web app and runs the browser tests, with up to 40 minutes allowed per job. As written, the lane runs on every push to main that touches the web app, plus weekly and on demand, and never on pull requests. CI is already saturated, so each extra heavy job delays everyone else's checks. This is the G9 part of the CI-capacity question: how much CI time to spend on Firefox and WebKit coverage.

**Why it's yours:** CI minutes and queue time are a shared budget. Trading how often the engines are checked against how fast every other PR gets its results is a priority call, not an engineering fact. It should also be consistent with whatever you decide for overall CI capacity.

**Options:**
- **1. As proposed: every push to main that touches apps/web, plus weekly, plus manual** — Catches an engine regression on the exact merge that caused it. During consolidation, with many merges a day, this adds 2 jobs per merge (WebKit-only) or 4 (both engines) to an already saturated queue. The concurrency setting caps this at one running and one waiting run on main.
- **2. Weekly, plus manual, plus only pull requests that change the lane's own files (recommended)** — Near-zero routine cost: one run a week, plus runs when someone edits the lane. A WebKit regression could sit on main for up to a week before the Monday run flags it. The lead must start a manual run on the exact head at each consolidation or release checkpoint. The PR trigger mirrors how the mobile lane is already triggered, and it is what makes 'green on the exact head' possible for #843 itself.
- **3. Manual only** — Zero cost unless someone remembers to run it. Coverage decays silently between checkpoints, which in practice is close to not having the lane.

**Recommendation:** Option 2: weekly, plus manual, plus pull requests that touch the lane's own files (the workflow file and playwright.native.config.ts).

**Why:** CI is saturated and the consolidation pass is merging many PRs. Weekly runs plus runs at each checkpoint match CLAUDE.md's rule that complete qualification is required at consolidation and release checkpoints, not on every merge. The PR-path trigger is also the only practical way to meet the lead's 'green on its exact head' rule before merging #843. With option B from D9a (WebKit only), each run is 2 jobs instead of 4.

**Risk:** Up to a week can pass between a WebKit regression landing and its detection, and finding the cause among a week of merges costs more later. It relies on the lead starting a manual run at every checkpoint, so that step should be written into the release and consolidation checklist.

**Effort after decision:** Folded into the D9a edit round: a few lines in the workflow's 'on:' block, about 15 minutes of agent work. No external people. Afterwards, CI costs one 2-job run per week plus checkpoint runs (each job up to 40 minutes; actual duration unverified).

**Unverified:** Actual job duration and CI minutes per native run. Only the 40-minute timeout is known.; How many pushes to main per day touch apps/web during the consolidation pass.; How this lane-specific choice fits the separate overall CI-capacity options; those were not part of this group's sources.


## G10 - Privacy feature gates that stay with the owner even after the code merges dormant (shielded pool #816, metadata-hardening #813, P12 selective disclosure #831, P13 confidential amounts #844)

### D10a — Shielded pool #816: approve the dormant merge, and confirm #816 as the PR that carries the real-proof test
PRs: #816, #799, #802, #803, #804, #805, #807, #808, #832

The shielded pool lets a payer deposit into a pool and later withdraw with a zero-knowledge proof, so the deposit and the withdrawal are harder to link. Its packages (pool-sdk, pool-prover, pool-circuits, pool-relayer) are already on main in an older form and nothing in apps/ imports them. #816 gathers every fix from six smaller PRs into one candidate: browser proof workers that can be cancelled, stricter checks on backup and sync input, a fix where one bad record made a whole note store unopenable, and a guard against reusing a change slot. It also adds an automated test that makes real proofs in Chromium, Firefox and WebKit. 'Merging dormant' means the code goes onto main and CI tests it, but the app gets no route, button or import and the Pages build check refuses it. 'Activating' would mean users can reach it, and that is not on the table here.

**Why it's yours:** The handoff names 'which PR carries the real-proof test' as an owner decision. The lead moved it onto #816 for convenience, and the handoff records that this 'stays open for owner confirmation'. Merging a 13.8k-line privacy feature stack also depends on your authorization for near-finished privacy work.

**Options:**
- **A. Approve the dormant merge and confirm #816 as the real-proof carrier** — Once #832 lands and #816 passes hosted CI on its exact head, the lead merges it and retires #799 and #802-#805 with evidence (#807 and #808 arrive through #832). Main gets the reviewed fixes and a stronger GPL guard in the Pages verifier, which now also refuses snarkjs, ffjavascript and related modules. It also gets a new workflow, pool-browser-qualification.yml: three browser jobs of up to 60 minutes each. It runs only when pool paths change, plus once a week and on manual request. The app gains nothing reachable.
- **B. Approve the dormant merge but keep the real-proof harness on #805** — One extra fix round to remove the harness and workflow from #816. #805 stays open indefinitely as a carrier PR. Main uses less CI, but nothing tests real proofs against main automatically.
- **C. Hold #816** — The pool fixes stay off main and six PRs stay open and drift as main moves. Main's dormant pool code keeps the defects #816 fixes. No user impact either way, because nothing is reachable.

**Recommendation:** Option A: approve the dormant merge and confirm #816 as the real-proof carrier. If CI capacity is your binding constraint, you may also tell the lead to drop the weekly cron line. Pool-path PRs would still trigger the test.

**Why:** Every donor head is already an ancestor of #816, and the handoff records no unique work left on the donors. One PR is easier to qualify and retire than six. The merge keeps the code dormant: no app, HTML, Vite or web-package reference, and the e2e tests moved out of apps/web. It also tightens GPL containment, because snarkjs is already in main's dependency tree. Keeping the harness elsewhere would cost a rework round and leave a permanent carrier PR.

**Risk:** The diff is large: 161 files and about 13.8k added lines, partly #832's content because #832 is merged in. The hosted pool-browser-qualification workflow has never run on this head; the only real-proof evidence is local, plus #805 run 46614449286 on its own carrier. Firefox already crashes in CI on #843 (#613), and whether that affects this workflow's Firefox job is unverified. All reviews were AI-assisted, not an external audit.

**Effort after decision:** 0-2 fix rounds, about 1-3 hours of agent work. Merge main in after #832 lands (ACTIVE_WORK.md conflicts are likely and additive). It then needs hosted CI on the exact head: core CI plus the first pool-browser-qualification run (3 jobs, up to 60 minutes each). No outside people. Before activation, the separate SP-D2 to SP-D5 engineering items remain: change-index reservation, checkpoints and completeness, orchestration, and fresh-device restore drills.

**Unverified:** Hosted CI results on head 56cb5e3e; the check-runs API was not read for this brief; Whether the Firefox CI crash (#613/#843) will affect the pool workflow's Firefox job; SP-D6: the PR body lists 'SP-D2-D6', but only SP-D2 to SP-D5 are defined in the handoff

### D10b — Shielded pool activation gates: trusted-setup ceremony, GPL bundling, external audit, KDF bound, duplicate records
PRs: #816

These are the questions that keep the shielded pool from ever going live, even after #816 merges. Ceremony: the proof keys came from one machine using a public 'random' value. The circuit README says anyone could forge proofs and drain a pool that uses them, so a real multi-person ceremony is required before anything holds value. GPL: the browser prover relies on snarkjs and related libraries licensed GPL-3.0, so shipping them inside the website could impose GPL terms, and browser bundling is blocked until you decide. Audit: only AI reviews exist. KDF bound: a pool seed backup can demand about 1 GiB of memory to unlock (scrypt logN up to 20; the default is 15), which could crash a phone tab, while lowering the limit could lock out backups made at a high setting. Duplicate records: the contract accepts a reused deposit record, and the local store keeps duplicates exactly as found; a future format version could reject them.

**Why it's yours:** Each gate needs something an agent cannot supply. The ceremony needs outside participants, the GPL question is a licensing or legal choice, and an audit means money and a vendor. The KDF bound and duplicate-record policy change persisted backup and data formats, which the stop-work record says must not break recovery of existing records.

**Options:**
- **A. Record all of them as activation gates and decide none now** — No work now. The status quo stays as is: the insecure dev ceremony is labelled in every header, GPL bundling stays blocked by THIRD_PARTY.md section 7 and the Pages verifier, there is no audit, import accepts logN 10 to 20, and duplicates are kept verbatim. The pool cannot be activated, shipped in a browser build or used with value until each gate is resolved.
- **B. Settle the KDF bound and duplicate policy now; defer the ceremony, GPL and audit** — 1-2 code rounds in the pool-sdk import path, and possibly a v2 note format. This risks stranding legacy exports and gives almost no benefit while no user can reach the feature. Decided before any device measurements exist (handoff item 6).
- **C. Put the pool on a release roadmap now: commission a ceremony, a GPL legal review and an external audit** — Needs outside people and money. Conflicts with the product recommendation in PRIVACY_PAYMENT_BETA.md to defer pools from beta. A live pool relayer would also risk the stop-work rule against new hosted privacy-service programs for this beta.

**Recommendation:** Option A: record all of them as gates tied to a future pool activation milestone, and decide none now.

**Why:** None of these gates affects a dormant merge. They matter only once real users, real value or a distributed browser build are involved, and all three are outside current scope (testnet only, nothing deployed, pools recommended as deferred from beta). KDF and duplicate choices made before device memory measurements could later force a second format migration.

**Risk:** Low while dormant. The main risk is someone later treating 'merged' as 'ready'. The ceremony and audit gates are what stop forged-proof theft, so the activation checklist must list them explicitly. Both handoffs and the circuit README already do.

**Effort after decision:** About 0.25 hours: one ledger and handoff line recording that the gates were deferred by the owner. No CI and no outside people. A later activation would need outside ceremony participants, legal advice on GPL, an external audit firm, and device memory measurements before the KDF choice.

**Unverified:** Whether bundling GPL-3.0 code into the browser build would legally require GPL terms for the UNLICENSED GhostPay bundle (needs legal advice); Whether an existing public ceremony (the circuits are forked from 0xbow privacy-pools-core) could be reused instead of a new one; circuit identity with upstream was not checked; Real memory use of logN 20 on target phones (no device measurements exist)

### D10c — Metadata-hardening #813: approve the dormant merge; keep the cryptographer review of derive.ts and the AT-MH-* tests as gates before wiring
PRs: #813, #643

Metadata-hardening is a toolbox of 28 optional privacy settings (the MH-* items). Examples: per-invoice keys, gas-limit bucketing, padded relayer requests, a stricter Content-Security-Policy, a link-safety lint, and Bitcoin transaction ordering. The package is already on main, and no app imports it. #813 finishes it (supersedes #643) with Bitcoin checks verified against official test vectors and a five-lens AI review whose 20 findings were all fixed with tests, including two medium ones: a bypass of the transaction-field allowlist and a CSP missing four directives. Dormant means only this package's code changes and nothing in the app uses it. Activating would mean wiring it into settings, the pay flow, the scanner and the relayer, as described in the wiring document.

**Why it's yours:** derive.ts decides how invoice keys are derived from one seed. DERIVATION.md says that if this ever changes or is wrong, 'funds sent to earlier meta-addresses can no longer be found', and that it 'has not been reviewed by a cryptographer'. ADR-0001 requires a new scheme id for any derivation change. A cryptographer is an outside person, and wiring the package changes default privacy behaviour, which is your call.

**Options:**
- **A. Approve the dormant merge and keep the derive.ts review and AT-MH-* tests as wiring gates** — Main's copy of the package gets the fixes and #643 retires. CI gains a 3-browser smoke job of up to 20 minutes per engine. It runs on every push to main and on PRs that touch the package, core-crypto, btc-silent-payments, package-lock.json or CI. Nothing changes for users.
- **B. Approve the merge and start the AT-MH-* acceptance tests now** — Those tests need the package wired into apps/web settings, the pay flow and the relayer, plus anvil e2e runs and a recording proxy (spec line 338). That is activation work and needs many rounds. AGENTS.md forbids activating unqualified capabilities, and per-invoice keys would change recovery.
- **C. Hold** — #643 and #813 stay open. Main's dormant copy keeps the unfixed findings, including the two mediums.

**Recommendation:** Option A: approve the dormant merge and keep the derive.ts cryptographer review and the AT-MH-* tests as gates before any wiring.

**Why:** The PR body says the lead's review of a3f44296 was clean on security and the follow-ups are fixed in 558ca70b. The work makes an existing dormant package safer at no user-facing risk. Derivation is pinned by known-answer vectors from an independent reference, so any silent change fails CI. The tests and the review only matter at wiring time.

**Risk:** Low while dormant. The smoke job adds CI load on every push to main and every lockfile PR, which matters given the account-wide CI stall. derive.ts depends on core-crypto's test-intended RandomSource hook; the vectors catch drift but do not make the design reviewed. Anchor-lint gaps stay open: script double-escape is not modelled, and the 'sticky foreign mode' check is noisy on pages with inline SVG.

**Effort after decision:** 0-1 fix rounds, about 1-2 hours of agent work: merge in current main (and #832 once it lands), then run hosted CI on the exact head, including the 3-engine smoke. No outside people. Later wiring needs the cryptographer review (outside person) and several rounds for the AT-MH-* tests.

**Unverified:** Hosted CI results on head 558ca70b (the PR body says Firefox and WebKit smoke ran in CI only; the last visible comment, on an older head, reports a Foundry download outage)

### D10d — P12 selective disclosure #831: merge the pre-mount hardening dormant; keep app mounting blocked until its prerequisites are met
PRs: #831, #832

P12 lets a user prove one specific fact without revealing the rest. Examples: 'I received this stealth payment' (using a DLEQ proof, the only zero-knowledge part), 'these invoice fields are true', or 'I hold this key'. The base package lands dormant through batch #832, together with a replay fix. #831 now adds hardening: secrets held in SecretBox, an export guard, and no caller-supplied randomness. The key danger is this: a stealth receipt reveals a shared value that, combined with an exported per-payment key for the same address, lets someone compute the payee's master spending key and take every stealth payment. Mounting, meaning letting the app create receipts, therefore first needs four things. (1) The app calls the guard in all four key-export paths (StealthExportPayment, StealthExportArchive, StealthExportRecovery, paymentKeyExport.ts) using a durable registry, with answers for restore on a new device, past exports and Tron addresses. (2) A human cryptographer reviews the DLEQ. (3) The key-possession statement moves to an S3 v2 tied to the asking website (SIWE), so a phishing site cannot relay someone else's challenge. (4) You decide whether F05 (GhostProof) is the consumer.

**Why it's yours:** Mounting is activation. The P12 handoff makes the F05 consumer decision explicitly the owner's. The export guard reserves permanently, so after a receipt that address's per-payment key can no longer be exported, recovery export included. That is a product trade-off against 'encrypted backups and independent recovery', which AGENTS.md lists as protected core privacy.

**Options:**
- **A. Approve the dormant merge of #831 after #832, and defer mounting** — Main's dormant P12 gains the L1, L2 and I4 hardening (331 tests in the package at 787fab7b). The app still has no import or route, and all four prerequisites stay as recorded gates.
- **B. Approve the merge and start the app-side export-guard work now** — That work edits four core recovery and export paths and needs a durable IndexedDB registry and backfill design. It would put a permanent export block in the recovery flows before anyone has decided P12 will ship, which risks the protected recovery core. Several rounds, plus browser e2e.
- **C. Hold #831** — Main keeps P12 without the hardening; it is still dormant, so there is no user impact. The hardening branch drifts, and the ledger keeps one more open PR.

**Recommendation:** Option A: approve the dormant merge of #831 after #832 and defer mounting. Do not start the app-side guard until you decide on F05, and put the DLEQ review and S3 v2 SIWE on the mount checklist.

**Why:** The hardening sits entirely inside the package. The handoff records 'lead review of 1a9eb877..ddc405c1: no blocking findings', and the R-D2 repair was re-reviewed and resolved. Merging it keeps the code that main already carries in its safest form. The app-side work only makes sense once P12 has a consumer and you accept the recovery trade-off.

**Risk:** Low while dormant. createStealthReceipt became async and needs an explicit risk acknowledgement and a registry, but nothing consumes it today. Two residuals remain until mount: bigint secret temporaries cannot be wiped, and the in-memory registry forgets its marks on reload.

**Effort after decision:** 0-1 fix rounds, about 1 hour of agent work. After #832 merges, merge main into #831, so the diff shrinks to the hardening. Then hosted CI on the exact head. No outside people for the merge. Mounting later needs a human cryptographer plus several rounds of app and e2e work.

**Unverified:** Whether AGENTS.md's protected 'selective-disclosure evidence' refers to P12 or to existing app evidence features; AGENTS.md does not name P12; Hosted CI results on 4b79f084; The text of the 'owner's 2026-12-03 consolidation directive' cited in the P12 handoff; this brief found it quoted only there

### D10e — P13 confidential amounts #844: approve the dormant maintenance merge; do not authorize a real FHE network test now
PRs: #844, #678, #840

P13 is research into hiding payment amounts with FHE (fully homomorphic encryption, via Zama's fhEVM). The package is already on main, and its gate refuses every settlement action in every configuration. #844 ports 21 audit fixes from #678 onto current main, plus one provenance address rule. One fix is rated High: B1, where anyone could make a fake 'payment' look verified, now closed by requiring events from the pinned router and token. A 'real FHE network test' would mean running against Zama's service on Sepolia testnet. That needs a GhostPay confidential router deployed there (today all GhostPay router and token addresses are null; nothing is deployed), pinned code hashes and use of Zama's hosted relayer. So it is not just a test: it is a testnet deployment plus a new hosted dependency.

**Why it's yours:** Current owner rules forbid deployments and new hosted dependencies without explicit authorization. The P13 record also lists eight open owner decisions, D1 to D8: settlement protocol, assets, an invoice-schema field, relayer exposure, fees, record-key custody, Zama licensing, and audit scope including the unmerged router fix cd544529.

**Options:**
- **A. Approve the dormant maintenance merge and defer the real network test and D1-D8** — Main's dormant P13 gets the fixes, including B1, and #678 retires. The gate still refuses all settlement, no app imports the package, and mainnet chain ids stay refused. #840 stays a separate owner decision (vault v4 timestamp cleanup #383 and #558/#559).
- **B. Approve the merge and authorize a Sepolia deployment plus a Zama relayer smoke test** — Needs your explicit testnet-deployment authorization, a testnet deployer, pinned code hashes from a reviewed source, and traffic to an outside hosted relayer. It conflicts with 'no deployments' and 'no hosted dependencies', and it comes before D1 (which protocol, if any). Several rounds of work.
- **C. Hold #844** — The High B1 fix stays off main's dormant copy (no user impact, since nothing is reachable). #678 stays open.

**Recommendation:** Option A: approve the dormant maintenance merge, and do not authorize the real FHE network test or decide D1-D8 now.

**Why:** #844 only hardens code already on main and changes no app, workflow or dependency file. PRIVACY_PAYMENT_BETA.md recommends deferring confidential settlement from beta. It also says that hiding the amount does not hide the sender and needs its own settlement milestone. A network test is only worth doing after D1 picks a protocol.

**Risk:** Low. There are 409 package tests and the coverage thresholds are unchanged. Known open items: rollback across sessions needs an external monotonic counter (D6), browser evidence is Chromium only, and the SDK glue is unverified at runtime.

**Effort after decision:** 0-1 fix rounds, about 1 hour of agent work: hosted CI on the exact head, then merge and retire #678. No outside people. A future real network test needs a testnet deployment authorization and the Zama hosted service, and should follow D1.

**Unverified:** Hosted CI results on d5c08682; Zama licensing terms for commercial use (recorded as D7; not checked here)

### D10f — Whether to commission an external human review now (cuts across D10a-D10e)
PRs: #816, #813, #831, #844

Every review of these four packages so far was done by AI agents. The PR bodies and handoffs all say plainly that this is 'not an external audit'. Three different external reviews are possible: a small, focused cryptographer review of two compact pieces (the P12 DLEQ proof and the metadata-hardening key derivation in derive.ts), a full audit of the shielded pool (circuits, contracts, prover, SDK, relayer), or an audit scope for P13 (decision D8). None is needed to merge the code dormant. Each one is needed before its own feature is switched on.

**Why it's yours:** Commissioning a review means spending money and choosing an outside person or firm. Only you can do that.

**Options:**
- **A. Commission nothing now; record 'human review required before activation' on each feature** — No cost now. All four features stay dormant and cannot be activated. Reviewing later means reviewing the final code, so the money is not wasted on code that changes before mount.
- **B. Commission one small, scoped cryptographer review now of the P12 DLEQ and metadata-hardening derive.ts** — A modest cost and coordination, and a head start if you want P12 receipts or per-invoice keys in v1.0. If the code changes before mount (for example S3 v2 SIWE or a move to direct scalar derivation), part of the review goes stale.
- **C. Commission a full external audit of the shielded pool stack now** — A large cost. Premature while the ceremony and GPL decisions are open and pools are recommended as deferred from beta. The circuits would also need re-review after a real ceremony.

**Recommendation:** Option A: commission nothing now. When you decide to put P12 receipts or per-invoice keys into a release, make option B (a small DLEQ and derive.ts cryptographer review) the first external spend. Leave the full pool audit (option C) until the pool has a release milestone.

**Why:** AGENTS.md forbids activating experimental or unqualified capabilities, and nothing in G10 is proposed for beta. External reviews only unlock activation. The DLEQ and derive.ts pieces are small, noble-based and pinned by tests, which makes them the cheapest and highest-value first review once activation is real.

**Risk:** Low while everything is dormant. The risk is timing: if you later want P12 or per-invoice keys for v1.0, starting the review late could delay the release.

**Effort after decision:** About 0.25 hours: one ledger line recording the decision. No CI and no outside people now.

**Unverified:** Cost and availability of any external reviewer (not researched)


## G11: repository governance (main protection, branch cleanup, unowned privacy backlog)

### D11a — Protect the main branch with a minimal setup that cannot get stuck
PRs: #833, #221, #827, #832

Right now any person or agent with write access can push straight to main, rewrite its history (force-push) or delete it. GitHub confirms this today: the protection API returns 404 'Branch not protected', the rulesets list is empty, and the repo is public. It has already caused damage. On 2026-12-02, commit b462329e went straight onto main without a pull request and broke main's CI in four ways. PR #827, the fix, is still open. Branch protection is a GitHub setting that makes main accept changes only through a pull request whose key checks pass, and it blocks force-push and deletion. ADR-0029 says branch protection is part of the Pages beta's security boundary, because whoever can change main controls the code the site serves.

**Why it's yours:** Only a repository admin can change this setting. The runbook in PR #833 says agent GitHub tools cannot change repository settings. It also changes how you work: under the recommended option, your own quick edits to main (like the stop-work docs commits 5cced8ef, 595a184b and c365dc41, which were pushed directly) would go through a pull request.

**Options:**
- **1. Leave main unprotected (status quo)** — Nothing changes in how you work. Another direct push or force-push can break or rewrite main again, and the security boundary that ADR-0029 relies on stays open.
- **2. Apply the PR #833 runbook as written (9 required checks, admins may bypass)** — This blocks force-push and deletion. But because admins may bypass, agents working under your account can still push past failing checks; commit 221cfa0d shows Codex work published under your identity. The runbook also requires the matrix names 'e2e (full)' and 'e2e (lean)' plus three CodeQL 'Analyze (...)' checks. It is unverified whether those report on docs-only PRs, where the e2e job is skipped. If a required name never reports, every PR waits forever, which is exactly the deadlock to avoid.
- **3. Minimal enforced protection (recommended)** — Require a pull request with 0 approvals, so you never need a second person. Require only three checks: 'typescript', 'contracts' and 'secrets-and-egress'. These are the ci.yml jobs that run on every PR and pass when a docs-only PR skips the heavy jobs; README.md:171 names typescript and contracts as the required-check gates. Leave 'require branch up to date' off. Apply the rules to administrators too. Block force-push and deletion. Optionally add a tag ruleset that stops v* release tags from being deleted or moved (no tags exist yet). Result: nothing reaches main unless those checks pass, and docs-only PRs still merge in minutes. Emergency override: you untick 'Do not allow bypassing' in Settings for a few minutes.

**Recommendation:** Option 3. Apply it right after #832 (which carries the #827 CI repair) merges and main's own CI is green.

**Why:** Option 3 enforces rules that already exist on paper: AGENTS.md says not to merge failing changes, and the lead already merges only when required CI passes on the exact head. It enforces them for everyone, including agents using your credentials, which admin bypass would not. It uses only check names that report on every PR, including docs-only ones, so no PR can get stuck. ci.yml labels typescript and contracts 'Stable required-check name' and uses if: always() so they pass when their jobs are skipped. 'Up to date' mode stays off so a merge does not force all ~176 open PRs to rebase and rerun CI, which matters for CI capacity. The browser e2e, lean-candidate and GhostID-dormancy jobs can be added later through one aggregate job, the same pattern ci.yml already uses.

**Risk:** If protection goes on while main is red, every PR fails until main is fixed; that is why the timing above matters. Your direct docs pushes now need a PR, which an agent can open and merge once checks pass. Because the rules apply to admins, a GitHub Actions outage blocks merges until you flip the override. Browser e2e is not required at first, so a PR that breaks only e2e could still merge until the aggregate gate is added.

**Effort after decision:** You: about 10-15 minutes in Settings > Branches, or run the corrected script from #833. Agents: 1 round (~1 hour) to update the #833 runbook to the chosen settings, then confirm with read-only GETs (protection and rulesets) after you apply it. Optional follow-up: 1 round (~1-2 hours plus one full CI run) to add a ci.yml aggregate job covering e2e (full/lean), lean-candidate and ghostid-native, which you then add as a fourth required check. No external people.

**Unverified:** The exact check-run names GitHub reports for skipped matrix jobs (e2e, ghostid-native) on a docs-only PR. Check-run endpoints were outside this brief's allowed reads.; Whether CodeQL default setup reports the three 'Analyze (...)' checks on every PR, including docs-only ones. PR #833 says default setup is 'configured'; not re-checked here.; Whether the credentials agents use carry admin rights, and so whether they could bypass non-enforced protection. Inferred from commit identity, not verified.; The github-pages and release environment reviewer settings (environment endpoints not read).; main CI's current red state, taken from the descriptions of PR #827 and #836 rather than from check runs.

### D11b — Branch cleanup policy (949 branches, nearly half not in main)
PRs: 

Besides main, the repository has 949 branches by my count today (the lead counted 948). 499 are fully merged: every commit on them is already in main, so deleting one removes only a name, never code, and the name can be recreated from a recorded commit ID. The other 450 hold work that is not in main. About 160 of those are the source branches of open pull requests listed in the ledger. The rest have no open PR and have never been audited. The clutter has a real cost: the ledger lists more than ten closed 'branch census' PRs (R9 through R40, #343, #263, #526) that each re-counted these branches.

**Why it's yours:** Your stop-work directive says 'Do not delete branches' and 'Original refs remain intact', so no agent may delete any branch without your explicit, scoped permission. A simple 'delete everything merged' would also destroy protected records. Five frozen archive/owner-stop-20261125 snapshots and six backup/* branches are fully merged, and 24 more fully merged branches are named in the archive manifest docs/archive/feature-freeze-20261125.json.

**Options:**
- **1. Keep every branch (status quo)** — Nothing can be lost. Clutter keeps growing (about 950 and rising), census work keeps using agent rounds, and agents keep mistaking old branches for live work.
- **2. Delete only fully merged branches, with exclusions and a restore manifest; audit unmerged ones read-only; auto-delete merged PR branches from now on (recommended)** — Never delete: archive/*, backup/*, any branch named in the archive manifest, automation/ghostpay-integration-lock, automation/ghostpay-work-claims, gh-pages and release/*. Also never delete a branch that is the head or base of an open PR (re-checked just before each batch), or one updated in the last 7 days, since it may be a worker's fresh branch with no commits yet. That leaves about 425 names to delete. A committed manifest records each name and commit ID, so any branch can be restored with one command. The ~450 unmerged branches get a read-only audit, and you decide on them later from a classified list.
- **3. Option 2, plus delete unmerged orphan branches after the audit (with an offline git bundle backup)** — The biggest cleanup, but it conflicts with the preservation directive, risks losing unpublished unique work, and needs your sign-off branch by branch.

**Recommendation:** Option 2: authorize deletion of fully merged branches only, under the exclusion list and restore manifest. Commission the orphan audit and decide on orphans later.

**Why:** Fully merged branches hold no unique code, so deleting them with a manifest is reversible and loses nothing. The exclusions keep every record the stop-work directive protects, including the lock and work-claim branches that coordination depends on. The audit (git cherry to find work already in main under different commits, plus mapping to closed PRs, the archive manifest and stopped-feature IDs) turns the ~270 unknown branches into a short list you can decide on with facts. Turning on GitHub's 'Automatically delete head branches' stops new clutter.

**Risk:** Docs and ledgers that cite a deleted branch by name will have dead links; the manifest lets anyone restore the branch. Manually deleting the base branch of an open stacked PR closes that PR (for example, #391 is stacked on consolidate/ghostpay-dormant-modules-1f782-20261121, which is unmerged and so excluded anyway); the base re-check before each batch guards against this. Turning on auto-delete changes the default for every future merged PR.

**Effort after decision:** Agents: 1 round (~1-2 hours) to build a dry-run manifest and exclusion report as a docs PR. You approve it. Then 1 execution round (~30 minutes) deleting in batches, re-checking open PR heads and bases before each batch. Orphan audit: 2-3 read-only rounds (~4-6 hours) producing a classified list for a later decision. Docs-PR CI only, no external people. Turning on auto-delete is a 1-minute Settings change for you.

**Unverified:** The lead's split of the 450 unmerged branches into ~176 with open PRs and ~272 without. My cross-check used only the ledger's PR list from the start of the pass; PR states have changed since.; Whether the 39 fully merged branches updated since 2026-11-26 belong to active workers.; How many unmerged branches are already in main under different commit IDs (squash or cherry-pick); that is the audit's job.; That GitHub retargets stacked PRs when auto-delete removes a merged head branch. This is from GitHub's documented behavior and was not tested in this repository.

### D11c — Unowned privacy capability: bulk receipt evidence (TM12) and padded scan windows (TM15, scan-source/padded.ts)
PRs: #222, #249, #836

When the app checks whether a seller was paid, it asks an RPC provider for data, and the pattern of those questions can hint at which payments belong to the seller. The privacy threat model proposes two ways to hide this. 'Bulk evidence' (TM12) fetches receipts for every payment on a page, not just the seller's own, so the provider cannot tell which ones matched. 'Padded scan windows' (TM15) widen the range of blocks being asked about so the exact range is not revealed. Both were written on 2026-11-18 in PR #222 (commit 72c4b533, which adds packages/scan-source/src/padded.ts with padRange/fetchPadded and the scanPrivacy.bulkEvidence test). They were later edited in commit 221cfa0d (from #249), and the cancellation fix 0322956e and scanClient.bulkEvidence (055d33e0) were added on other branches. None of it is on main. Because these old commits sit underneath 100+ stale branches, each salvage session treated them as someone else's job. The privacy salvage PR #836 deliberately left both out.

**Why it's yours:** This would add a new privacy capability, not repair something on main. Your rules allow only selected near-finished privacy work and forbid activating experimental or unqualified capabilities, so including or deferring it is a scope decision only you can make.

**Options:**
- **1. Defer to a post-beta privacy item, record the source commits, port nothing now (recommended)** — No new code. Main keeps its current behavior; according to #836, main's windowed scan client already aligns requests to a grid and randomizes their order and timing. The work stays preserved on PR #222's branch and in the threat model for a later release.
- **2. Port padded.ts and its tests as a dormant library only, not wired into the app** — About 1 round. It adds code that nothing uses and gives users no benefit; main's scan-source already has padWindow.
- **3. Port and wire opt-in bulk evidence and padded scanning into the web app** — 4-6+ rounds, plus design review, an assessment of RPC cost and correctness, new consent text and e2e tests. It competes with beta qualification for review and CI capacity and would itself be a new, unqualified capability.

**Recommendation:** Option 1: defer TM12 and TM15 as a named post-beta privacy candidate, recording the source commits. Do not port library-only code that nothing uses.

**Why:** Main already covers most of TM15's benefit. TM12 adds RPC traffic, and main's threat model rates its cost 'Medium-high (cost, correctness)' and TM15's as 'High'. Neither is near-finished against today's main: the source is about 1,800 commits behind, according to #836. Doing it now would delay beta work and add an unqualified capability, which the owner clarification rules out.

**Risk:** Deferring leaves an existing, documented limitation in place: the RPC provider can see which receipts the seller fetches. The risk of losing the work is low, because it is preserved, but the branches privacy/hardening-recommendations and chatgpt/ghostpay-tm-hardening-20261118 must stay excluded from any cleanup (see D11b).

**Effort after decision:** About half a round (~30 minutes). When #222 and #249 are retired after #836 merges, a docs note in the ledger or backlog records TM12 and TM15 (and the other unported items #836 lists: TM8, TM9, TM11, TM13, TM14) with their source commits. Docs CI only, no external people.

**Unverified:** That main's grid-aligned, randomized scan windows give protection equivalent to padBlocks. This is #836's claim and was not independently tested.; The actual RPC cost of bulk evidence on a public testnet RPC.

### D11d — Two orphaned regression tests: wiping keys during master-backup encryption, and the wallet token-request disclosure e2e
PRs: #632

Two browser tests were written but never reached main. The first (commit ebf7c92c, 2026-11-18, spec 18 recovery, apps/web/e2e/stealth-export.spec.ts) checks that if you press 'wipe keys' while the app is still encrypting your master key backup, the half-made backup is thrown away and nothing downloads. Main has the master-backup panel (StealthExportMaster.tsx, with a Cancel button) but no test of wiping during that step. The second (apps/web/e2e/wallet-token-disclosure.spec.ts, commits 902464ad and 697cb731, 2026-11-23) checks that the 'what your wallet will be asked to approve' screen shows the exact token permit or transaction and handles a wallet rejection. Its original commit also changed eight app source files (WalletDisclosure.tsx, wallet.ts, walletCallSummary.ts, walletDisclosure.ts, payExec.ts, policy/send.ts, policy/withdrawalJournal.ts, securityKeys.ts) and added a wallet test fixture (walletFixture.ts) that main does not have.

**Why it's yours:** Both cover protected core mechanisms (encrypted backups with independent recovery, and external-wallet disclosure), but nobody is assigned to them. The wallet test may turn into a small product fix. Someone has to own them, and you set the priority against other beta work.

**Options:**
- **1. Assign both as core regression work (recommended)** — Each test is first ported to main's current screens, using synthetic fixtures only. If it passes, main is confirmed safe. If it fails, the smallest fix is made in its own reviewed PR.
- **2. Port only the stealth-export wipe test now; defer the wallet-token test** — Less work now (about 1 round). External-wallet token-request disclosure stays without end-to-end proof until later.
- **3. Record both as not ported and drop them** — No effort. Two protected behaviors stay unproven in the browser; if main has a bug in either, it ships into the beta undetected.

**Recommendation:** Option 1. Assign both to one core owner (for example the recovery/UX salvage worker), with failing-test-first porting and narrow fixes only.

**Why:** Both protect behaviors the owner clarification lists as mandatory. Porting the test first is cheap: either it confirms main is fine, or it finds a real bug before beta. This is core recovery and disclosure maintenance, not a stopped product.

**Risk:** The wallet test can grow into a change across several wallet and payment files; keep it narrow and independently reviewed. The old stealth-export test pauses the crypto step through a probe to time the wipe click, so a careless port could be flaky. Both add e2e CI time.

**Effort after decision:** 2-3 rounds (~3-6 hours of agent work): about 1 round for the stealth-export test and 1-2 rounds for the wallet test plus any fix. Each needs a full CI run including Chromium e2e. No external people.

**Unverified:** Whether main already throws away the master-backup export when keys are wiped during the KDF step. No test covers it, and the code path was not traced.; Whether main's wallet disclosure already binds its fields to the exact request, which decides if the port needs a product change.


## G12: CI capacity

### D-CI1 — Free up GitHub Actions runners now: (a) pause other repos, (b) cancel stale GhostPay runs, (c) larger runners, or (e) upgrade the account plan
PRs: #827, #832

GitHub limits how many CI jobs one account can run at the same time, and every repository on the account shares that limit. On a Free account the limit is 20 jobs, 5 of them macOS. On Pro it is 40, still 5 macOS. GhostPay had 127 runs waiting and only 0-1 running, so something else is holding the slots. Your other repositories (circula, Unaltered) are the likely cause, but nobody has checked yet. Most of the waiting GhostPay runs will fail anyway: the current main has a known build break (the Circuit Drift Labs footer link fails the bundle scan), and only #827/#832 contain the fix. Every PR will also need a fresh run after #832 lands. GitHub already drops an older queued run when the same PR gets a new push, so the 127 are mostly separate PRs, not repeat pushes.

**Why it's yours:** Cancelling runs is an action on GitHub. The lead tried and a permission classifier blocked it, and only your own message can approve it. Pausing CI in circula or Unaltered affects your other projects, which is outside the lead's scope. Larger runners or a plan upgrade cost money and change account settings.

**Options:**
- **(a) Pause or cancel CI in your other repos (circula, Unaltered)** — If those repos are holding the shared slots, GhostPay gets up to all 20 (Free) or 40 (Pro) back within minutes, and those projects' CI stops until you turn it back on. It does not shrink GhostPay's own queue of 127 runs, and most of those will fail on main's known break anyway. Free and reversible.
- **(b) Approve the lead cancelling queued GhostPay PR runs, except #827, #832 and main** — The queue drops from about 127 runs to a handful, and #832 (the PR that repairs main) runs first. Cancelled PRs show a grey 'cancelled' check and get a fresh run on their next push, or when the lead re-runs them in merge order after #832 lands. No code changes, free and reversible. On its own it barely helps if other repos are holding almost all the slots.
- **(c) Larger GitHub-hosted runners** — Not available to this account as it is. GitHub's docs describe larger runners as set up by organization or enterprise owners on the Team or Enterprise Cloud plans. You would have to move GhostPay into a paid organization and pay per minute even though the repo is public. The repo and Pages address (djshellshoxxx.github.io/GhostPay) would change, and every workflow's runner label would need editing. That is days of work and money, and it does nothing about the doomed runs.
- **(e) Upgrade the personal account from Free to Pro (only if it is currently Free)** — The shared limit doubles from 20 to 40 jobs. The macOS limit stays at 5. It costs a small monthly fee (exact price not checked) and needs no code changes. It does not remove the waste: GhostPay's load would fill 40 slots too unless D-CI2 is also done.

**Recommendation:** Pick (b), and add (a) only if a 2-minute check shows your other repos are using the runners. Do not pick (c). Steps: (1) Open https://github.com/djshellshoxxx/circula/actions and https://github.com/djshellshoxxx/Unaltered/actions and look for running or queued runs. In a terminal you can instead run `gh run list -R djshellshoxxx/circula --status in_progress` and the same for Unaltered. If runs are going and that work can wait a few hours, cancel them or temporarily switch Actions off: in that repo go to Settings > Actions > General > 'Disable actions', and remember to turn it back on. (2) In the lead's session, type in your own words: "I approve cancelling queued GitHub Actions runs in djshellshoxxx/GhostPay for all pull requests except #827 and #832. Do not cancel runs on main or tags, and do not touch other repositories." (3) If the session still blocks the cancel, run this yourself in a terminal logged in to GitHub: gh run list -R djshellshoxxx/GhostPay --status queued --limit 500 --json databaseId,event,headBranch --jq '.[] | select(.event=="pull_request" and .headBranch!="fix/static-guides-back-to-top" and .headBranch!="nodata/keen-babbage-gklp72") | .databaseId' | xargs -n1 gh run cancel -R djshellshoxxx/GhostPay (#827's branch is fix/static-guides-back-to-top and #832's is nodata/keen-babbage-gklp72). (4) Optional: check your plan at https://github.com/settings/billing. If it says Free, consider (e) later, but only after D-CI2.

**Why:** (a) and (b) are both free, take minutes and can be undone, and they fix different halves of the problem. (b) removes waste: runs that will fail on main's known break and must be re-run after #832 anyway. (a) gives back capacity if your other repos are using the shared slots. (c) is not available to a personal account and would break the public URL. (e) helps but cannot keep up with the current per-PR load alone.

**Risk:** Low. Cancelling leaves 'cancelled' checks on held or salvage PRs until they run again. If the lead cancels a run it needed, the cost is waiting time for a re-run, not lost work. Pausing other repos delays their CI. Nothing here touches code, keys, funds, contracts or privacy behavior.

**Effort after decision:** Lead: about 15-30 minutes (one scripted cancel pass, then re-running PRs in merge order after #832 lands). You: about 5 minutes for the check, the optional pause and the approval message, plus turning other repos back on later. No external people. A full code-PR run (#832) is about 33-36 jobs. Rough estimate: 1-2 hours of wall time once GhostPay gets most of the 20 slots (job durations not measured).

**Unverified:** Which repos or jobs are actually holding the account's slots (circula and Unaltered were not inspected); Whether the account is on Free or Pro; Current GitHub docs do not explicitly say 'not available to personal accounts' for larger runners; that conclusion comes from them being described only for organizations/enterprises on Team or Enterprise Cloud; Pro plan price; Whether the permission classifier will accept the owner's approval text in the lead session; Job durations, and therefore the 1-2 hour estimate

### D-CI2 — Cut GhostPay's own CI load per push (option d): move heavy lanes off pull requests, and optionally run only fast checks on draft PRs
PRs: #842, #843, #816, #835

On current main, every push to a PR that touches app or package code starts about 33-36 CI jobs. 27 of them come from the main CI file alone: 7 unit-test groups, 2 browser test profiles, 3 GhostID profile checks, 7 contract jobs and others. When packages change, the CLI is also tested on Windows and macOS. Some open PRs add more: #842 adds 8 phone/tablet simulator jobs (4 on macOS, which uses up most of the 5-macOS limit) and 6 browser jobs, and #816 adds 3. With 13 salvage sessions pushing draft PRs, 20 shared slots cannot keep up, so the queue will fill again after D-CI1. The lead has already prepared a narrowing for #842 (commit 1398de2f), and #843 already keeps its heavy lane off PRs.

**Why it's yours:** CLAUDE.md says the full CI suite 'runs on every pull request'. Running less on PRs, or skipping the full suite on drafts, changes that rule, and only you can change it. It also moves some Windows/macOS and extra-browser coverage from before merge to after merge.

**Options:**
- **(d0) No change beyond #842's prepared narrowing** — No policy change. Each code-PR push still costs about 33-36 jobs, and the queue rebuilds within hours of normal sibling activity, even after D-CI1.
- **(d1) Move heavy lanes off PRs; keep the full Linux suite on every push** — CLI Windows/macOS legs move to main pushes, nightly and manual runs, with Linux staying on PRs. #842's simulators and extra engines are narrowed (1398de2f). Pool browser checks run Chromium only on PRs. The 7 contract jobs run only when contract or Foundry paths change. That saves about 2-9 jobs on a typical PR and about 12-14 on #842. A Windows/macOS-only or contract regression from a non-contract path would show up on main after merge instead of before. About 2-3 hours of agent work.
- **(d2) (d1) plus: draft PRs run only a fast set; the full suite runs when the lead marks a PR 'Ready for review'** — The fast set is change detection, typecheck, lint and the secrets/egress scan. That cuts about 30 of roughly 36 jobs from every draft push. Salvage drafts already merge only through the lead, so the lead marking a PR Ready becomes the moment CI runs. A draft must show an explicit 'full CI not run' failing check rather than skipped-equals-green, so it can never look qualified. Siblings rely on local affected checks for feedback until Ready. The CLAUDE.md wording changes to 'full CI runs on every pull request before merge'.

**Recommendation:** Pick (d2). If you want every push to keep running the full suite, pick (d1) instead. Owner step: in the lead's session, type in your own words: "I approve changing GhostPay CI so draft PRs run only the fast checks, and the full suite runs when a PR is marked Ready for review and on every push after that, with the required checks failing, not skipping, on drafts. Move the CLI Windows/macOS legs, mobile simulators and extra browser engines to main, nightly and manual runs, and update the CLAUDE.md wording to match." The lead lands it as one CI PR after #832 merges and D-CI1 has freed capacity.

**Why:** Most of the load is the 27 Linux jobs that every draft push repeats, not macOS. Moving macOS and Windows off PRs, as in (d1), mainly protects the 5-slot macOS limit. Rough arithmetic with assumed ~10-minute jobs: about 13 sessions pushing a few times a day at 33 jobs a push needs more runner time than 20 shared slots can give. (d2) brings that within reach and fits the existing rule that only the lead merges after green CI on the exact head. All coverage still runs before merge, or on main and nightly.

**Risk:** Medium if built carelessly, low if built as specified. GitHub reports a skipped job as 'Success' even for a required check, so drafts must fail the gate explicitly. The lead should add a test in scripts/tests/workflows.test.mjs proving a draft cannot show green. Bugs on Windows/macOS or in extra browser engines are found after merge, on main or nightly, instead of before. Sibling sessions get CI feedback later. The change itself edits ci.yml, so it needs one full CI pass.

**Effort after decision:** One CI PR after #832 lands: about 3-5 hours of agent work for (d2) or 2-3 hours for (d1). It covers ci.yml, cli-operator.yml, pages.yml, beta-acceptance.yml, hosting-kit.yml, folding 1398de2f into #842, the #816 workflow, scripts/tests/workflows.test.mjs and the CLAUDE.md wording, and it needs the ghostpay-security-invariants skill because it is a CI change. Expect 1-2 fix rounds and one full CI pass, which needs D-CI1 capacity first. No external people. PR runs use the PR merged with main, so each PR picks up the new rules on its next run after this lands.

**Unverified:** The lead counted about 15-17 jobs per push; the source count here is about 33-36 for a PR touching apps/web and packages. The difference may reflect narrower PRs or how checks were counted; Job durations and push frequency used in the capacity arithmetic; Which checks are required by branch protection (not read); Whether macos-26 is a stable GitHub runner label (a macos-26 job did run on #842 per its comment)

### D-CI3 — Pause the two scheduled OpenAI-funded workflows while consolidation runs
PRs: #809, #810, #811, #812, #823, #824, #825, #826

Two workflows on main run on a timer and call OpenAI using a repository secret. 'GhostPay Parallel Research and Verification' runs at 10:43 and 22:43 UTC daily: 6 jobs per run, and it opens up to 4 research PRs. 'GhostPay API-Funded Cloud Development' runs daily at 08:37 UTC. This consolidation pass closed 8 of those research PRs as fully superseded. They were opened by github-actions[bot] on 2026-11-30 and 2026-12-02. Their CI cost is small (about 12 jobs a day), but they spend OpenAI money and add PRs while the lead is trying to shrink the list.

**Why it's yours:** They spend your OpenAI budget through your secrets. Turning a workflow off is a repository-admin action, and you set these automations up.

**Options:**
- **Keep them running** — New research PRs keep arriving twice a day for the lead to review or close. OpenAI spend continues. A few runner slots are used daily.
- **Disable both in the Actions tab until consolidation ends** — No new AI research PRs or OpenAI spend. It takes 2 minutes, involves no code, and you can re-enable them with one click. No PR check depends on their scheduled runs.
- **Remove the schedules in code** — Permanent, and it needs a PR and a CI pass. That is more than this moment requires.

**Recommendation:** Disable both now and revisit after consolidation. Steps: go to https://github.com/djshellshoxxx/GhostPay/actions and click 'GhostPay Parallel Research and Verification' in the left list. Use the '...' menu at the top right and choose 'Disable workflow'. Repeat for 'GhostPay API-Funded Cloud Development'. Re-enable them the same way later.

**Why:** Their recent output was judged fully superseded, they cost money, and they add work for the lead during the busiest consolidation window. Disabling them is instant and fully reversible.

**Risk:** Very low. You lose independent AI research reports for a while, and the recent ones added nothing new. No product code, test coverage or release gate depends on the scheduled runs.

**Effort after decision:** You: 2 minutes. Agents: none. No CI or external people needed.

**Unverified:** Whether the codex-cloud daily run currently produces PRs or stops at its preflight; Actual OpenAI spend; Whether the research PRs triggered PR CI: they were opened as github-actions[bot], which suggests GITHUB_TOKEN, and events from GITHUB_TOKEN normally do not start workflows


## Critic corrections (apply over the text above)

- **D-G1b**: The brief says the freeze manifest puts #592 under the fiat stop. The manifest says the opposite. #592 is listed under pricing_hold_prs (disposition hold_non_beta_reference_pricing), with the note 'Feed-priced checkout/relayer qualification, not F13 provider/off-ramp conversion ... preserve shared amount parsing and exact arithmetic'. STOP_WORK_20261125.md also says '#592 is held as non-beta reference-rate checkout/relayer qualification; it is distinct from F13 provider conversion.' So #592 is not a stopped-product hold. The protected fiat shared core (exact amount parsing, integer bounds, shared arithmetic, persisted reference-currency compatibility) could sit in it, and the brief only lists that as 'unverified'.
  - **Fix:** Describe #592 as a separate non-beta pricing hold, distinct from F13, not a stopped product. Make the shared-core check a precondition of closing it, not an unverified aside: diff #592's amount, arithmetic, invoice-schema and reference-currency changes against main before it closes. Offer 'close #614/#371/#621 now; close #592 after that check' as the recommended variant.
- **D5a**: The plain explanation says Mythril 'flags the same 13 items on every run (10 Low, 3 Medium)'. That is wrong. The packet (MYTHRIL_OWNER_DECISION_PACKET.md @146e18d5) says 'The same 11 historical records (plus R12 and R13, each reported in some runs)'. Its artifacts show R1–R12, then R1–R11 plus R13, then R1–R11. The brief also contradicts itself: its own risk text says some records are timeout-dependent, and D6c reports 11 findings (8 Low, 3 Medium) on #492 and on main.
  - **Fix:** Change it to: 11 findings (8 Low, 3 Medium) appear in every hosted run; R12 and R13 (Low, timeout-dependent) appear only in some runs; the registry has 13 records in total (10 Low, 3 Medium). Also align the risk sentence: per the packet, R8 is in all hosted artifacts and was only not reproduced locally.
- **D5a/D5b**: Option 1 applies docs/audits/mythril-disposition-gate-authority.patch, which also edits release.yml. It replaces the strict '.runnerExitCode == 0' release requirement with a check against the registry. D5b then recommends doing this without the packet's own owner-only precondition (branch protection or CODEOWNERS before step 1). The packet itself warns that 'anyone who can push could set approved'. Together these weaken an existing release gate (AGENTS.md: 'Preserve existing safety and release gates'), and the brief does not say clearly that it is recommending a waiver of that precondition.
  - **Fix:** State plainly that D5b option 1 waives a precondition set in the packet and changes a release gate, and that this is an owner-only security decision. Add and recommend a narrower variant: let the checker decide pass/fail in contract-analysis.yml (PR and nightly runs), but keep release.yml's runnerExitCode==0 requirement until a separate agent account and branch protection exist. No tagged release or deployment is planned before then (README Status, ADR-0015), so this costs nothing now.
- **D5a**: This conflicts with G6. D5a says to 'close #212, #225 and #763 ... as superseded'. But #212 ('CI/supply-chain owner packet, Dependabot composite-action scanning, unwired Mythril disposition checker') also carries the .github/dependabot.yml change. D6c and D6d rely on that change: D6d says to stack the config change on #212, and the ledger lists #212 as batch-merge for W-F.
  - **Fix:** Close only #212's Mythril-checker part as superseded by #819, using the same wording the brief uses for '#255 Mythril parts'. Land #212's Dependabot composite-action change through W-F, or fold it into the D6d config PR, before #212 is retired.
- **D2b**: The rationale says 'The HOLD's own condition is about promotion; a dormant merge keeps that gate intact.' The #829 banner says otherwise: 'Merging needs an explicit owner decision (5f promotion gate: ADR, independent security review, separate release)'. The HOLD ties merging itself to an ADR and an independent security review. Option 2 replaces that review with one more AI review.
  - **Fix:** Say that option 2 waives, for the merge, the banner's ADR and independent-security-review conditions, and that the extra review is an AI review, not a security review. Alternatively, require an ADR-LOG entry before the merge. Also note that modules.json still says P04 is implementation_authorized:false, so a merge must update that entry.
- **D2a**: (a) modules.json on main marks P04, P06, P08, P12 and P13 as 'specification-only, implementation_authorized: false', not only P04 and P06. (b) The lead already put P12 (#831 at a9ec50e1) into #832, and #832's body lists it as landing, before any owner rule exists. The recommendation therefore ratifies an agent action after the fact, and the brief does not say so. (c) The 'independent review' condition in the rule would be met by AI reviews, while the 5b/5f gate says 'independent security review'. (d) #831's head has since moved to 4b79f084, past the a9ec50e1 included in #832.
  - **Fix:** Say explicitly that option 1 ratifies the lead's inclusion of P12 in #832, and that #832 must not merge until D2a is answered (option 2 or 3 means taking P12 out). Add 'update modules.json status for any merged module' to the rule's conditions. Label the review condition 'independent AI review (not a security review or audit)'. Note that the later P12 pre-mount hardening (L1, L2, I4 on 4b79f084) needs its own follow-up, and that GitHub will not mark #831 merged automatically.
- **D2d/D4b**: The two decisions give opposite recommendations for #558. D2d: fold its unique scheme-2 rows into #830's docs or tests, keep unused code out of apps/web and close #558; if P06 stays a draft, keep #558 on hold. D4b: keep it on its branch; merge #558 (apps/web/src/lib/keyRoleInventory.ts) alongside #830 if #830 is accepted; otherwise close it with a preservation note. The two disagree on both branches.
  - **Fix:** Use one decision for #558. D2d's fold-in fits better with 'no unused code in apps/web'. Limit D4b to #559 and point to D2d for #558.
- **D2d**: The effort says '#840 needs one push to drop the files', but D4a recommends closing #840 and keeping its branch.
  - **Fix:** Under D4a option 1, make no push to #840. Take #558's rows from commit adf95ca2d directly into #830's rebase round.
- **D3d**: STOP_WORK_20261125.md says 'Do not ... remove persisted data formats, or break recovery of existing records.' Purging the v4 scan checkpoints deletes stored data of a persisted format. The brief cites STOP_WORK as evidence, but it does not tell the owner that option 1 needs an explicit owner exception to that clause. Also, '#818 never reads v4' is true only for the production services factory. #818 still builds localCheckpointStore (defaultServices.ts line 45) and still reads and writes services.checkpoints when privateScanStore is undefined (Scan.tsx lines 181, 570 and 739).
  - **Fix:** Present option 1 as an owner exception to the 'do not remove persisted data formats' clause. Justify it: the v4 cursor is a rebuildable cache, not a recovery record, and main already purges v1–v3. Record the exception in DEVIATIONS. Require the purge to run only where the private store is active. State the principle that separates this from D4a (deleting a scan cache vs. making a one-way change to recovery data), so G3 and G4 do not look inconsistent.
- **D3b**: Option 1 rests on the 'owner's 29 Nov approval'. Its only source is coordinator comment 7254175099 ('Owner approved ... in the November 29 conversation'), which is an agent's report, not the owner's own words. The brief lists it as unverified but never asks the owner to confirm it. Also, #821's 96/75,000 limit is itself a separate admission limit, so 'only #800 follows the owner direction' is overstated. The real reasons to decline it are the coordinator's 'proposed admission policy, not accepted' and #821's missing controls.
  - **Fix:** Add an explicit confirm question: 'Did you approve guarded QA-I1 recovery and separate REV-I6 admission/persistence limits on 29 Nov?' Have the continuation prompt commit the answer to SECURITY_FINDINGS. Rephrase the reason for declining 96/75,000 to rest on the coordinator's verdict and #821's missing controls (txDigest, staged recovery, zero-call checks).
- **D9a/D7a**: D9a says that under option B, Firefox 'stays untested in automation'. D7a says no workflow tests real Safari. But D7a's recommended #790 workflow runs real Firefox on windows-2025 and real Safari on macos-15 (device-compatibility.yml matrix). The two lanes overlap, and each is presented without the other, also with respect to CI cost (macOS runners have tighter concurrency).
  - **Fix:** Cross-reference them. D9a should say that #790, if merged, gives Windows Firefox and macOS Safari smoke coverage (narrower than full e2e), which partly offsets dropping Playwright Firefox. Put both lanes under the single CI-capacity decision.
- **D8a**: The risk section lists ADR-0015 gates 2–4 as still open but leaves out gate 5. ADR-0029's own table marks it 'Partly met ... no header-capable primary host exists, so the Pages instance is currently the only one. Owner decides whether that is acceptable.' Accepting ADR-0029 also accepts that. A minor citation is also wrong: verify-release-exclusions.mjs is at build-pages.sh line 183 on 09af80e3, not line 190.
  - **Fix:** Add gate 5 (GitHub Pages as the only instance, with no header-capable primary host) to what the owner accepts, and correct the line citation.
- **D6a**: The recommended tooling-only split changes lockfile versions; vite alone adds two new transitive packages. Yet neither the consequence nor the effort requires regenerating THIRD_PARTY.md. Only the later viem PR gets that requirement, while D2c and D7a require THIRD_PARTY updates for their changes, and the --check is not wired into CI.
  - **Fix:** Add 'regenerate THIRD_PARTY.md (docs/tools/third-party-table.mjs), record new licences, and check this manually because CI does not' to the split PR's steps.
- **D6d**: The rationale relies on 'the alert check covers security-driven cases' while it proposes ignoring whole package stacks (@zama-fhe/sdk, @fhevm/*, Hardhat, chai). The brief does not check whether dependabot.yml ignore rules also suppress Dependabot security-update PRs for those packages. It only says that security updates are 'a separate mechanism' and that whether they are enabled is unverified.
  - **Fix:** Mark as unverified whether ignore conditions also suppress security updates, and check GitHub's documentation before adopting them. Prefer ignoring only update-types version-update:semver-major for those stacks rather than ignoring the packages entirely.
- **D-G1b/D-G1c**: Both have agents editing STOP_WORK_20261125.md, the binding owner record (D-G1b: 'the four held PRs paragraph gets a one-line update'; D-G1c: a deferral line). D-G1a rightly rejects an agent's STOP_WORK edit on #636's branch as 'not an owner decision'. The brief does not say how an agent edit here differs. D-G1c also assumes D2a option 1 ('P12 ... still lands through #832 as planned').
  - **Fix:** Say that the owner's answer authorizes the lead to make that exact STOP_WORK edit on main, quoting the owner's message in the commit, or that the owner makes the edit. Note D-G1c's dependency on D2a.

## Critic: missing decisions

- **CI capacity: the three options and a recommendation**: The user explicitly asked for 'recommendations for one of the three options for CI capacity'. The draft refers to 'the most conservative of the three CI-capacity options' (D7a) and 'the lower-CI-capacity option' (D6d), and D9b admits these 'were not part of this group's sources'. No decision in the visible draft defines the three options or picks one. It must gather every CI setting the brief spreads across groups: D9b's native-lane triggers, D7a's Mac/Windows lab, D10a's weekly pool cron (3 jobs of 60 min), D10c's 3-browser smoke on every push to main and every package-lock.json PR, D6c/D6d's Dependabot cadence and the paid cron workflows, D7b's optional job, the #636 flag job and the #653 anvil lane. It must also state the known fact (from #832's body) that hosted CI has been stalled account-wide since about 05:01Z, cause unverified, so the owner chooses with the bottleneck in view. This group may sit in the truncated part after D10c. If so, check that it is sourced and not invented.
- **#720 GhostPayRouter contract change (payERC20WithPermitAndBuffer, ADR-0030)**: #834's body says '#720 contract part ... Spec 13 §2 on main still says contract change, deferred… requires re-audit, and ADR-0030 is not on main. This needs an owner decision.' The ledger still lists #720 as finish-then-merge under W-G. The brief treats it only as a condition inside D5a (if it lands, all 13 Mythril approvals go stale) and as an ADR number clash in D8b. The owner should get a direct defer/proceed question. Recommend deferring: it is a contract change needing a re-audit and it conflicts with D5a. The question should also resolve the ADR-0030 number clash with #653.
- **Blanket authorization for GitHub writes and owner-record edits in the continuation prompt**: Many recommendations (about 25 closes with evidence comments, [ARCHIVED] retitles, ledger and STOP_WORK edits, the #380 pointer) are GitHub writes or edits to binding owner records that agents may not make on their own (D6b and D8b say so individually). The continuation prompt the user wants needs one explicit, bounded grant: which PRs may be closed, the rule that branches are never deleted, and which owner documents may be edited, quoting the owner's message.
- **Paid scheduled AI workflows and external saved worker loops: keep, pause or narrow during consolidation**: ghostpay-codex-cloud (daily at 08:37) and ghostpay-parallel-review (10:43 and 22:43) spend API credit and CI time. External saved loops still post to #380 hourly, and #800's external worker (FR07-E) writes to a PR the brief wants a single writer for. D6c buries the keep/pause question inside a dependency bump, and D3b/D7d touch it only in passing. It is a standalone owner decision tied to CI capacity and to single-writer integration.
- **Padded/bulk-evidence scan source backlog (scan-source/padded.ts)**: The 2026-12-03 ledger says the bulk-evidence tests need code absent from main and call it 'a new privacy capability that needs an owner/scope decision'. The brief omits it.
- **Confirm or deny the owner statements recorded only by agents**: Several recommendations rest on owner statements that appear only in agent-written text: the F04 dormant exception of 11-26 (D-G1a), the Pages go-ahead of 11-28 (D8a), the journal approval of 11-29 (D3b), and possibly the P04 HOLD (D2b). One short confirm/deny checklist would let the continuation prompt record each answer on main, instead of leaving them as 'unverified' across groups.
- **Release-readiness treatment of the Firefox and Tor gap**: Under D9a option B and D3f option 1, automated Firefox coverage is dropped, while Tor compatibility is protected shared core (AGENTS.md). The owner should decide whether 'one manual Firefox and Tor Browser pass' becomes a written release blocker in RELEASE_READINESS. Recording it only in DEVIATIONS or a checklist note is not enough.

## Critic verdict

The brief is mostly sound but needs revision before it goes to the owner. I spot-checked 28 factual claims against the sources. Correct: the staleness counts for #636, #614, #592, #371, #621, #323, #324, #391, #456, #457 and #602; #614's three docs-only files and its donor heads being ancestors of main; the five archive refs; the F05/F10 percentages and future-catalog rule 7; the LATE-M1 and IDLE-M1 rows in SECURITY_FINDINGS; the spec 19 deferral; the release.yml runnerExitCode gate; the viem override and the Node 22 pins; the paid-workflow cron schedules and the pin regex; #840's ungated retention panel on the lean Scan path; #818's v1–v3 purge pattern and its untouched journal files; #829's metadata and HOLD banner; #830's missing THIRD_PARTY row and COMPATIBILITY coverage; #790's matrix; #665's run.json size, conflict-free merge and 3-commit lag; #843's triggers; #816's workflow, dev ceremony and logN range; GPL snarkjs already on main; the stopped-product guard; P12 inside #832. Wrong or misread: #592 is called a fiat-stop item when the manifest and STOP_WORK say it is distinct from F13; Mythril is said to flag 'the same 13 on every run' when it is 11 every run plus 2 in some; the #829 HOLD condition is read as promotion-only; one line citation has drifted (build-pages.sh line 183, not 190). Contradictions between groups: #558 (D2d vs D4b), pushing to vs closing #840 (D2d vs D4a), closing #212 vs relying on its dependabot.yml change (D5a vs D6), Firefox and Safari automation (D9a vs D7a), and the deletion of persisted data (D3d vs STOP_WORK, against D4a's compatibility stance). Security-gate concerns: D5a/D5b would relax the release.yml Mythril gate while waiving the packet's own branch-protection precondition; D2a/D2b count AI reviews as the 'independent security review' the specs require and ratify after the fact the lead's inclusion of P12 in #832. None of the recommendations reactivates a stopped product: F04, the fiat items and F10 are all closed or deferred. The largest omission is that the CI-capacity decision the user explicitly asked for (three options plus a recommendation) is not defined anywhere in the visible draft. Also missing: a direct #720 router-contract decision and a bounded write authorization for the continuation prompt. The draft was cut off in D10c (G10: its effort, and whatever covers P13 #844), so that part was not reviewed.
