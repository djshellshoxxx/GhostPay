# Candidate inventory (source-pinned to main 1366f40c, 2026-12-09)

Method: 237 open PRs listed; heads fetched (`refs/pull/N/head`); for base=main PRs the source-only patch (docs/md/logs
excluded) was tested against main with `git apply -R --check` (already present) and `git apply --check` (preimage still
matches main, so NOT integrated). Stacked PRs (83) cannot be tested that way and were read by hand. PR-to-file overlap was
computed from `git diff --name-only <merge-base> <head>` for all PRs.

## Seed candidates

| Seed | Class | Evidence |
| --- | --- | --- |
| #410 bearer QR warning for malformed flags | Already integrated | `apps/web/src/lib/qrKinds.ts:258-266` strict `=== true`; test `qrKinds.test.ts:168` |
| #294 rejected conflicts keep idle deadline | Already integrated | `packages/qr-exchange/src/assembler.ts:85-86` (lastActivity set after conflict check); consolidation claim at ACTIVE_WORK.md:5522 |
| #300 one-way quick-hide | Already integrated | `PrivacyControls.tsx`, donor tests merged by #761 (`PrivacyControls.donor300.test.tsx`) |
| #354 privacy-safe focus restoration | Already integrated | `WalletDisclosure.tsx:78-93` has body/documentElement/disabled/inert guards; tests `WalletDisclosure.test.tsx:75-95` |
| #602 recurring M4 fixture repair | Blocked by another feature | base #456 -> #396 -> #391 -> #371 (held, owner stop); `private-recurring` path absent on main; F10 stays dormant |
| #765 + #797 stress replay runner | Ready for completion | `scripts/stress/` absent on main; #765 `git apply --check` clean, #797 mergeable; only other carrier is held integration PR #842 (draft, 78 files, last update 2026-12-03) |
| #788 handoff tooling | Docs only, stale | `docs/ai/HANDOFF.md` rewritten 2026-12-03; defer to campaign close-out |

## Owned elsewhere (not eligible)

- Consolidation batch 3 (#906, 434 files): donors #834-#839, #841, #845, #846, #847, device lab (#783/#790 follow-ups), BTC bughunt lows, passphrase follow-ups.
- Audit-recovery claims (#899): #875-#883, #891, #894; C01-C13 PRs #885-#941; P12/P13/P14; pools; amount-blur; hops; Tor QA #916; release-integrity #889; system invariants #925/#937/#942; micro-226 static server #935.
- #842 stack carries #753/#773/#782/#793/#797: held, depends on #818.

## Eligible so far

See `LEDGER.md`.
