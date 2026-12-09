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
  the behaviour is missing from main. 541 are dated October or November and sit under the Dec-3 ledger's donor sets;
  they are not re-triaged here.
- December branches with no PR, triaged:

| Branch | Disposition | Evidence |
|---|---|---|
| `fix/privacy-mode-storage-denial-20261201` | **Candidate 1, in progress** | Masking fails open when the `localStorage` getter throws; `privacyMode.tsx` unchanged on main since the donor base |
| `fix/qr-image-cancel-20261201` | Blocked: active owner | #890 (`qa/gp-input-qa-20261208`, updated 2026-12-09) rewrites `decodeQrImage` in the same file |
| `fix/invoice-fragment-case-20261201` | Duplicate of lead work | Same defect as #845 bug #2 (lead batch 3); #897 also edits `invoice-link.ts` |
| `integration/core-completion-20261201` | Superseded in parts | Composition of the three donors above plus `integration/privacy-core-donors-20261201` (netstate tests, merged via #832) |
| `claude/pages-frame-guard-1796545933` | Duplicate of lead work | `frameGuard` is carried by #836 (lead batch 3) |
| `fix/pipeline-consent-qualification-20261201`, `fix/privacy-import-layers-20261201`, `docs/offline-signer-unknown-effect-20261201`, `test/feature-qualification-tools-20261201` | Deferred, lower priority | `privacy-pipeline` is a dormant testnet PoC; 50+ files of tooling; not on the beta path |
| `qa/recovery-cross-engine-20261201` | Deferred | Test config only; commit `7048a5db` adds a stray `GhostPay` gitlink that must not be merged |
| `docs/advanced-privacy-specs-20261201` | Docs only, deferred | Research specs; no runtime |
| `agent/independent-audit`, `agent/zk-shielded-payments`, `p12/durable-issuance-registry-20261208`, `test/privacy-acceptance-p12-20261205`, `nodata/friendly-hamilton-of2le4`, `future/p13-confidential-amounts` | Owned | Active Antigravity, P12, P13 and P14 sessions |
| `codex/ghostpay-research-*-46839348748` | Obsolete | Their PRs #809–#812, #823, #824 were closed as superseded on 2026-12-03 |
| `automation/ghostpay-integration-lock` | Not a candidate | Lock ref |

## Candidates

| # | Source | Branch / PR | Base → head | Unique change | Status | Tests | Merge |
|---|---|---|---|---|---|---|---|
| 1 | `fix/privacy-mode-storage-denial-20261201` @ `b661c47c` | `nodata/funny-ramanujan-gw0z08` | `ed1f19d1` → (see PR) | `readPrivacyMode` reads `window.localStorage` inside the fail-closed `try` | In progress | See below | Not merged |

### Candidate 1 evidence

Filled in as checks run.
