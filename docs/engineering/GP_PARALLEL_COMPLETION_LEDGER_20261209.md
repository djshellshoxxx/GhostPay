# GP-PARALLEL-COMPLETION lane ledger (2026-12-09)

Coordinator: Claude Code lead, session `01KtKj8mpRAd5CaQq54iQLL9`, branch `nodata/peaceful-newton-7qq1bn` (PR #907).
Base main at start `79389d42a`. No integration lease is held (generation 81 expired 2026-12-04T08:40Z): this worker
merges nothing and pushes only to its own lane branches. Not an audit; every review below is AI-assisted.

## Lanes

| Lane | PR | Branch | Scope | State |
| --- | --- | --- | --- | --- |
| A | #927 | `nodata/peaceful-newton-7qq1bn-lane-a` | F18 PL-7 parity test (privacy-pipeline vs privacy-profiles `RULES`), dormant, devDependency only | draft, 97 tests, 3 reviews |
| B | #928 | `nodata/peaceful-newton-7qq1bn-lane-b` | fund-recovery register REC-P1-04/05/07 re-traced; 2 regression tests; no product change | draft, matrix run recorded |
| C | #919 | `nodata/peaceful-newton-7qq1bn-lane-c` | recovers #779 (stealth export key check before dedupe, later-version refusal) | draft, patch-equivalent to donor |
| C2 | #929 | `nodata/peaceful-newton-7qq1bn-lane-c2` | recovers #820 (shared-core privacy retention and stopped-product dormancy gate) plus review fixes | draft, gate run on a real lean build |
| E | #932 | `nodata/peaceful-newton-7qq1bn-lane-e` | `@ghostpay/hops` (dormant, Weak): anvil e2e against the real `GhostPaySweepRelayer`, CI wiring, total-fee budget and spec 4.4 reconcile fixes found by the e2e | draft, 30 e2e + 99 package tests, 100% coverage |
| G | #946 | `nodata/peaceful-newton-7qq1bn-lane-g` | recovers #813 (`@ghostpay/metadata-hardening`, dormant standalone) donor-equivalent, then fixes WEB-7/7d/8/9 (anchor lint state tracking), SCAN-1/2 (address window, intrinsic Set/Map), ID-3, BTC-1 | draft, 751 tests, two independent verifier rounds (first rejected, second approved) |
| D | none (read-only) | none | independent reviews of #873 and #889 | findings below, not posted on those PRs |

Donor dispositions: #779 recovered (C). #820 recovered (C2); #815 is a smaller duplicate of the same gate and is
superseded by it. #852 depends on unmerged #818 replay code (hold). #753 overlaps #842 (hold). #792 needs files not on
main (hold). #855/#860 are not recoverable as whole PRs (stale base, conflicting `ACTIVE_WORK.md`, `apps/web` wiring, add/add
conflicts); only their dormant-library parts are recoverable later without activation.

## Pages / docs milestone synchronization

Every lane determined its Pages impact: A none (test-only), B none (internal register), C none (codec correctness, no
public text), C2 none for public text; E none (dormant package, tests, CI wiring; hops stays Weak and unadvertised); G none (dormant package, no `apps/*`, no public text); behaviour change is containment only (the Pages build now fails closed on
stopped-product names, routes and flags in emitted files). No lane touches a public page, `help.html`, `privacy.html` or
the app. Pages deployment is a manual `workflow_dispatch` on main with `deploy=true` and is not performed by this worker.
No dormant or stopped feature is advertised or activated.

## Lane D findings (read-only, two independent reviewers per PR, heads reviewed 2026-12-09)

Recorded here, not posted on the PRs (their owners are live).

### #873 (P12 reconciliation receipts), head `080d22b35`: approve-with-fixes

Update: #873 was merged to main by the owner at 2026-12-09T08:26:46Z at exactly this reviewed head, so the findings below
are open follow-ups on main, not pre-merge blockers. Nothing was changed by this worker.

| Sev | Where | Finding |
| --- | --- | --- |
| medium | `ux-vault/src/reconciliation-portable.ts:441` | P12F-001 is half closed: forged signatures are refused, but an archived receipt is not tied to the seller's own signer key. The vault scope (`sellerKeyId`, chain) carries no receipt-signer binding, so a validly signed foreign-signer receipt is accepted (R3-02). |
| medium | `:408`, `:1223`, `:1370` | Foreign-signer receipts count toward the shared `MAX_ARCHIVED_RECEIPTS=500` cap: a backup of 500 valid foreign receipts squats the archive. |
| medium | `:1219`, `:586` | The `archiveReceipt` no-op matches a stored receipt by signature only and stored entries are never re-verified on read, so a poisoned vault keeps its entry. |
| low | `:1359` | P12F-006 stale import consent reproduced for `receiptSkippedCount`. |
| low | `:716` | Within one backup receipts are not deduplicated by payment; conflicting same-signer receipts for one payment can both enter. |
| info | `:1216`, `:1339`, fuzz test | Accessor TOCTOU between verify and store; up to 500 verifications on the main thread at preview and activation; the model-based fuzz uses one signing key only and never generates foreign signers or tampered same-signature entries. |

Forged-signature rejection (R3) is confirmed fixed at preview and at activation.

### #889 (REL release integrity), head `4a753eb23`: approve-with-fixes (security reviewer: reject)

| Sev | Where | Finding |
| --- | --- | --- |
| high | `scripts/release/verify-release-core.mjs:2330-2372` | Both reviewers: a verified signed git tag alone yields `authenticity=verified` and `RESULT: verified (integrity + authenticity)`, although tarball, `SHA256SUMS`, manifest and SBOM are unsigned and bound to the tag only through attacker-controlled self-description. |
| medium | `:2289`, `verify-tag.sh:32` | When only `--allowed-signers` is given, `--pgp-keys` is not forwarded, so `verify-tag.sh` falls back to `.github/release-signers/pgp-keys.asc` inside the checked-out tree, bypassing the user's pinned key. |
| medium | `:855` | `validateSbom` lockfile cross-check passes vacuously (only top-level `library` components compared; hash compared only when a sha-512 exists). |
| medium | `:1919` | A signed policy has no freshness or monotonic binding: `expiresAt` optional, expiry only a warning, no minimum `generatedAt`; an older validly signed policy is accepted (rollback of revocations / `minimumVersion`). |
| medium | `docs/handoffs/GP_RELEASE_INTEGRITY_20261208.md:6` | Handoff says "merged under explicit owner authorization" but the PR is open and unmerged. |
| low | `.github/actions/release-verify/selftest.sh:32` | The hardened `verify.sh` rejects `selftest.sh`'s own baseline fixture. |
| low | `verify-release.mjs:126` | `--ancestor-of`/`--tag` without `--verify-tag`, and `--policy-sig` without `--policy`, are silently ignored with exit 0. |
| low | `:1707` | `ssh-keygen -Y find-principals` gets the whole payload on stdin; payloads around 300 KB or more hit EPIPE and a valid signature is rejected. |
| low | `:1995` | `sanitizeDiagnosticText` strips paths but not control characters; attacker-controlled manifest strings reach stdout raw. |
| info | `fuzz-release-integrity.mjs`, `release-integrity-offline.test.mjs` | Fuzz and stress harnesses are not CI-wired and crash without `ssh-keygen`; the 11 SSH-path tests skip without it; `normalize-sbom.mjs` and `validateSbom` disagree on `file:vendor/...`. |

The high item belongs to the owner's merge decision for #889: it should not be described as "authenticity verified" for
a tag-only result.

## Open items from lanes E and G (not fixed here)

- Lane E (#932, dormant hops): chain-time grace margin (DEVIATIONS 14 residual); `reduce` `fail` to `retry` has no deadline gate;
  leg-0 residue shrinks the fee-budget base. Owner decisions are written in DEVIATIONS 14 and 16. Builder commits carry an Opus trailer.
- Lane G (#946, dormant metadata-hardening): state-sequence hole class is sampled, not proved; Bitcoin parts unverified (no `bitcoind`);
  a specific finding after `UNMODELLED_CONTENT` is not guaranteed; session-only evidence (64-target campaign, real-engine DOMParser
  differential) is not in the repository; `THIRD_PARTY.md` generated table is already stale on main. Not an audit.
- Coordination note (other orchestrator `GP-ANTIGRAVITY-PARALLEL`, comment on #907 at 14:58Z): 17 of its PRs are ready for review
  and #912 is held draft pending #913. That comment cites integration lease generation 81; this worker last read that lease branch as
  expired (2026-12-04T08:40Z), holds no lease, and merges nothing. Merge authority remains an owner/coordinator decision.

## Owner decisions and blockers

1. Integration lease / merge authority: none held; nothing merged by this worker.
2. `main` has no branch protection (`docs/ai/HANDOFF.md`).
3. Tagged release path (`scripts/release-build.sh`, `release.yml`) builds the FULL profile and runs none of the exclusion
   or content gates (finding on #929); owner decision: build lean for release or wire the gate in.
4. REC-P1-05 stays an owner decision; the sweep-journal discard scope (register section D, #928) is an owner decision.
5. P13 decisions D1-D8; P14 gates C-1 ceremony, PC-14 licence, external audit.
6. Pages deployment is manual; not performed here.
