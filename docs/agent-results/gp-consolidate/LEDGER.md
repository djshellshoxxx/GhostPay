# GP-CONSOLIDATE ledger

Mission: finish unowned, unique open PRs and branches, then hand merge-ready ones to the owner. Worker: Claude Code
session `session_01KtKj8jJ8xMg1XU198BSWNc`, branch `nodata/funny-ramanujan-gw0z08`. GhostPay is experimental,
testnet-only and not audited. Nothing here is a release or security claim.

## Rules in force (checked 2026-12-09)

- Main `ed1f19d13cb45c31cc42dff7f79a1c326bfa1cb3`. `main` has no branch protection.
- Integration lock `automation/ghostpay-integration-lock`: generation 81, owner `codex-ghostpay-f483cf413900`,
  `expires_at` 2026-12-04T08:40Z. Not taken over. The owner merges; GP-CONSOLIDATE never merges or closes PRs.
- Lead coordinator: session `session_01KtKj8js7qBC4HdfskFxjiV` (2026-12-03 ledger
  [`PR_CONSOLIDATION_LEDGER_20261203.md`](../../engineering/PR_CONSOLIDATION_LEDGER_20261203.md)). Its reply on
  2026-12-09 01:29Z: it holds local batch 3 (`158db1ddb`, unpushed) with #834 #835 #836 #837 #838 #839 #841 #845 #846
  #847 and every `*-20261203` `fix/` or `salvage/` branch, plus #813 #816 #818 #840 #842 #843 #829 #830. #831 belongs
  to the P12 session and #854 to Codex.
- Free for GP-CONSOLIDATE: a PR or branch outside that list, not claimed in ACTIVE_WORK, not one of the owner's
  C01/C05/C06/C10/P12/P13/P14/P12-FINAL sessions, and not updated by an agent since 2026-12-05.
- Merge handoff: PR number, exact head SHA, CI run URL and review verdict, sent to the owner and to the lead.
- Stop-work directive [STOP_WORK_20261125.md](../../ai/STOP_WORK_20261125.md) is binding.

## Inventory (2026-12-09 01:30Z)

- [`open-prs-20261209.tsv`](open-prs-20261209.tsv): 204 open PRs with mergeable state, check-run tally and the
  2026-12-03 ledger action and owner. Every PR opened on or before #833 has a ledger owner (W-A..W-M, HOLD or OWNER
  DECISION). Every PR after #833 is either held by the lead, owned by an active session (updated after 2026-12-05) or a
  dependency bump.
- [`branches-without-open-pr-20261209.tsv`](branches-without-open-pr-20261209.tsv): 616 non-archive remote branches
  ahead of main with no open PR; 609 carry commits whose patch IDs are not in main. Patch-ID uniqueness does not prove
  the behaviour is missing from main. By PR history: 251 had a PR closed unmerged (dispositioned at closure), 175 had a
  PR merged and carry later commits, 190 never had a PR. Of the never-PR set, 51 are the lead's `*-20261203`
  branches, 37 are `future/*` spec stubs (many for stopped products), and the October and early-November ones
  are snapshots, backups or evidence ledgers with unrelated or very old bases. The never-PR branches with code are
  triaged below. The 175 merged-PR branches have no commits dated after their merge; most were merged into stacked, non-main bases (for example #884 into the P12 stack), so they are not candidates.
- December branches with no PR, triaged:

| Branch | Disposition | Evidence |
|---|---|---|
| `fix/privacy-mode-storage-denial-20261201` | **Candidate 1, in progress** | Masking fails open when the `localStorage` getter throws; `privacyMode.tsx` unchanged on main since the donor base |
| `fix/qr-image-cancel-20261201` | Blocked: active owner | #890 (`qa/gp-input-qa-20261208`, updated 2026-12-09) rewrites `decodeQrImage` in the same file |
| `fix/invoice-fragment-case-20261201` | Duplicate of lead work | Same defect as #845 bug #2 (lead batch 3); #897 also edits `invoice-link.ts` |
| `integration/core-completion-20261201` | Superseded in parts | Composition of the three donors above plus `integration/privacy-core-donors-20261201` (netstate tests, merged via #832) |
| `claude/pages-frame-guard-1796545933` | Duplicate of lead work | `frameGuard` is carried by #836 (lead batch 3) |
| `fix/pipeline-consent-qualification-20261201` | **Candidate 3: runtime commit ported to #904** | `dc93fcc9` gates every reconciliation read on CP-5 consent and the read-address route; the tooling and evidence commits depend on files not on main and stay on the donor |
| `fix/privacy-import-layers-20261201` | **Candidate 4: runtime commit ported to #904** | `09bbf83d` makes import refuse unsupported privacy-layer controls instead of silently downgrading them |
| `docs/offline-signer-unknown-effect-20261201`, `test/feature-qualification-tools-20261201` | Deferred, lower priority | Stacked on the consent branch with 40+ tooling files; `privacy-pipeline` is a dormant PoC |
| `qa/recovery-cross-engine-20261201` | Deferred | Test config only; commit `7048a5db` adds a stray `GhostPay` gitlink that must not be merged |
| `docs/advanced-privacy-specs-20261201` | Docs only, deferred | Research specs; no runtime |
| `agent/independent-audit`, `agent/zk-shielded-payments`, `p12/durable-issuance-registry-20261208`, `test/privacy-acceptance-p12-20261205`, `nodata/friendly-hamilton-of2le4`, `future/p13-confidential-amounts` | Owned | Active Antigravity, P12, P13 and P14 sessions |
| `codex/ghostpay-research-*-46839348748` | Obsolete | Their PRs #809–#812, #823, #824 were closed as superseded on 2026-12-03 |
| `automation/ghostpay-integration-lock` | Not a candidate | Lock ref |
| `primary/sweep-review-20261128` | **Unique payment-safety work; blocked by owners** | Review-then-sign for direct sweeps (G07-D2) and a gas-funding linkage warning (G07-D1); not on main. `Sweep.tsx`/`sweep.ts` are edited by #895, #886 (C01) and lead batch 3. Reported to the lead; the lead will not claim it. **Owner to assign** |
| `codex/invoice-expiry-recovery-devnet` | Unique but contested; maybe partly superseded | Late payment after expiry (register REC-P1-04). `Scan.tsx`/`scanClient.ts` are owned by #818/#852/#854/#886, and `reconciliation-portable.ts` by #873. Main already has some late-payment review (`1308f185`). Reported to the lead; the lead will not claim it. **Owner to assign** |
| `automation/20261124T1637Z/bug/hostile-text-fresh-payer` | Likely superseded (not fully verified) | Main has the sole-copy delete guard (`sellerKeys.deleteSoleCopy`); `keystore-portable.ts` is claimed by audit fix 8C (#899) |
| `recover/ghostpay-canonical-json-descriptors-20261121-r10` | Integrated | Only remaining difference is `delete value[1]` vs `Reflect.deleteProperty` in tests |
| `evidence/ghostpay-vault-rekey-qualification-20261120` | Integrated | No remaining code difference from main |
| `nodata/practical-johnson-e0fbpm` | Owner decision | `merchant-billing` refund lifecycle (REC-P1-05 area); merchant billing is adjacent to the stopped F04 scope |

## Candidates

| # | Source | Branch / PR | Base → head | Unique change | Status | Tests | Merge |
|---|---|---|---|---|---|---|---|
| 1 | `fix/privacy-mode-storage-denial-20261201` @ `b661c47c` | [#904](https://github.com/djshellshoxxx/GhostPay/pull/904) | `ed1f19d1` → `3679da70` | `readPrivacyMode` reads `window.localStorage` inside the fail-closed `try` | Review approved; CI running | See below | Not merged |
| 2 | Dependabot | [#849](https://github.com/djshellshoxxx/GhostPay/pull/849) | `1556904e` → `95f91995` (update-branch to main) | cross-spawn 7.0.6 → 7.1.2 (GHSA-w3gc-668g-rf8f, Windows only); dev-only via eslint; lockfile only | Verified; CI running | Integrity hash matches the registry | Not merged |
| 3 | `fix/pipeline-consent-qualification-20261201` @ `dc93fcc9` | [#904](https://github.com/djshellshoxxx/GhostPay/pull/904) (same PR) | `ed1f19d1` → see PR | `privacy-pipeline` executor: CP-5 consent and route self-test on every reconciliation read | Review approved; CI pending | See below | Not merged |
| 4 | `fix/privacy-import-layers-20261201` @ `09bbf83d` | [#904](https://github.com/djshellshoxxx/GhostPay/pull/904) (same PR) | `ed1f19d1` → see PR | `privacy-pipeline` import: invalid explicit layer controls return `null` (no silent downgrade) | Review approved; CI pending | See below | Not merged |
| — | Dependabot | [#870](https://github.com/djshellshoxxx/GhostPay/pull/870) | — | Actions bump | Not to merge as-is | Owner decision D6c (2026-12-03): land only the three `actions/setup-python` v7.1.0 swaps (`6d4fd22b`), carried by lead batch 3. The `openai/codex-action` and `peter-evans/create-pull-request` swaps need an explicit owner OK | — |

### Candidate 1 evidence

- RED on main `ed1f19d1`: `npx vitest run src/lib/privacyMode.storage-denial.test.tsx --coverage=false` → 4 failed, 2 passed (`expected false to be true`).
- GREEN: storage-denial, privacyMode, SensitiveContent, AppShell.masking and PrivacyControls suites → 5 files, 49/49.
- `npm run typecheck -w apps/web` exit 0; `npm run lint -w apps/web` exit 0; `bash scripts/scan-secrets.sh` OK.
- `npm test -w apps/web` (coverage on, thresholds unchanged): 363 files passed, 2 skipped; 4875 tests passed, 49 skipped; exit 0. Run on `3679da70`.
- Independent review (separate agent, read-only): approve. Verified fail-closed for a throwing getter, null `localStorage` and throwing `getItem`; the user can still unmask (an unsaved `savePrivacyMode(false)` sets the override); no caller depends on the old behaviour; no mock leakage.
- Security: no new storage, network or logging. The change only turns a fail-open into fail-closed.

### Candidate 3 evidence

- RED on main: `executor.consent.test.ts` with main's `executor.ts` → 32 failed, 3 passed.
- GREEN: `npm test` in `packages/privacy-pipeline` (coverage on, thresholds unchanged) → 13 files, 782 tests passed.
- `npm run typecheck -w packages/privacy-pipeline` exit 0; `npx eslint packages/privacy-pipeline/src` clean; package build OK; `node scripts/agent/package-map.mjs --check` current.
- Trial merge with #860 (`test/privacy-acceptance-core-f18-20261205`): conflicts only in docs, none in code.
- Independent security review (separate read-only agent, stronger model): approve, no findings at confidence 80 or above. Verified: no `reconcile()` call bypasses the gate; no fail-open path; every refusal stops or pauses the run; EX-1/EX-3 hold; the CP-5 grant cannot cross a plan rehash. Notes below the bar, now addressed in docs: README EX-4 row cites the new test; DEVIATIONS item 15 records that CP-5 is asked once per operation, so each `advance()` poll asks again. Not addressed (out of scope, pre-existing or low): a refused resume on an already paused run keeps the old pause reason; `outputs`/`quote`/`health` are not reconcile reads and are not gated.

### Candidate 4 evidence

- RED on main: `serialize.layers.test.ts` with main's `serialize.ts` → 30 failed, 29 passed.
- GREEN: package `npm test` (coverage on, thresholds unchanged) → 14 files, 841 tests passed. Typecheck and eslint clean.
- No consumer of `sanitizePipeline`/`sanitizeRun` outside the package; no workspace depends on `@ghostpay/privacy-pipeline`.
- DEVIATIONS renumbered: the donor's item 15 is item 16 here, because candidate 3 added item 15.
- Independent review (separate read-only agent, stronger model): approve, no findings at confidence 80 or above. It verified, by probing a compiled build, that `__proto__`, `constructor` and `toString` transport keys and a `null` route are refused; that `sanitizeRun` has no lenient path; and that every run the current code can create still reloads (same allow-lists as `checkLayerShape`, `defaultLayers`, presets). Its suggested guard test was added: four parsed prototype-name keys are refused. With the purpose check removed, all four fail. Package suite: 845/845.
- Not addressed (pre-existing, caller-only): `isRec` accepts non-plain objects such as a `Map` passed in code.
