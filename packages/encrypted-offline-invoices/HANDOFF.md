# P04 module handoff (encrypted-offline-invoices)

Experimental, dormant, unmerged. Fixture-only evidence. Not audited, qualified, activated or released.

## State

- Branch: `nodata/laughing-mccarthy-gtocg7` (session-designated stand-in for `future/p04-invoice-privacy-isolated`).
- Base: `origin/main` 09af80e3. Draft PR: djshellshoxxx/GhostPay#829 (HOLD, experimental).
- Ownership claim: `docs/ai/ACTIVE_WORK.md`, entry dated 2026-12-03.

| Commit   | Content                                                        |
| -------- | -------------------------------------------------------------- |
| 87c2dcba | facade                                                         |
| 418fae58 | lock/preview repairs, docs, fuzz, browser harness              |
| ee709bae | repair packet 3 (first Opus review)                            |
| d205628c | evidence, requirements matrix, handoff                         |
| 14cc9387 | repair packet 4 (independent re-review)                        |
| 76f0fb3d | packet 4 evidence                                              |
| a81f0254 | stronger evidence tests (independent Sonnet test audit F1-F8)  |
| 1e65aa81 | repair packet 5 (independent Opus security review of 14cc9387) |
| e2058e9c | Chromium evidence for 1e65aa81                                 |
| 00a8bdee | repair packet 6 (independent verification of packet 5)         |
| ba821eeb | requirement rows for packets 5 and 6                           |
| afe89ed3 | Chromium evidence for packet 6                                 |
| fa86d2a4 | repair packet 7 (independent verification of packet 6)         |
| fc532106 | Chromium evidence for fa86d2a4, matrix totals, this handoff    |
| 81b633b2 | repair packet 8 (independent verification of packet 7)         |
| ea3db1ca | Chromium evidence for 81b633b2, matrix totals                  |
| 367ef017 | handoff at packet 8                                            |
| 439af2f1 | repair packet 9 (independent verification of packet 8)         |
| (head)   | Chromium evidence for 439af2f1, matrix totals, this handoff    |

## Owned paths

- `packages/encrypted-offline-invoices/**` (new workspace).
- Shared files, additions only: the workspace entry in `package-lock.json`, one row in `THIRD_PARTY.md`, the
  regenerated `.claude/skills/ghostpay-package-map/PACKAGE_MAP.md` and the `ACTIVE_WORK.md` claim. Nothing else in
  the repository was changed.

## Results at 439af2f1

| Check                                                          | Result                                                         |
| -------------------------------------------------------------- | -------------------------------------------------------------- |
| `npm test -w @ghostpay/encrypted-offline-invoices`             | 368/368 pass, 9 files; coverage 97.91/96.76/100/99.15          |
| `tsc --noEmit`, eslint, prettier (src, docs)                   | clean                                                          |
| `node --test scripts/tests/lean-core-reachability.test.mjs`    | 4/4 pass (package not reachable from apps/web or relayer)      |
| `node scripts/agent/package-map.mjs --check`                   | current                                                        |
| `bash scripts/scan-secrets.sh`                                 | OK                                                             |
| `node packages/encrypted-offline-invoices/browser/qualify.mjs` | Chromium 158 PASS, 59 checks x 3 passes (`browser/RESULTS.md`) |
| Firefox, WebKit, physical devices                              | BLOCKED: not installed                                         |
| `scripts/testnet/verify-sources.test.mjs` (unrelated baseline) | fails locally: Foundry `cast` not installed                    |

PR CI is red on inherited base failures from #828 (`index.html: unexpected origin or hostname`), identical on main
09af80e3 and targeted by djshellshoxxx/GhostPay#827. Not caused by this package.

## Requirements

`docs/REQUIREMENTS.md`: 21 verified, 16 partial, 5 out-of-scope, 1 blocked (5f-15 Tor/different origin),
1 missing (5f-16 before/after comparison), 1 pending (5f-17 independent human review).

## Open items

1. Independent human review of the secret flow and threat model (5f-17). The AI reviews below are not a
   professional audit.
2. Firefox, WebKit and physical-device qualification (A10 partial, BLOCKED here).
3. P06 (key roles) and P11 (metadata policies) exist only as local stand-ins (DEVIATIONS 2, 5). Key roles are
   caller-asserted; one public key can hold only one role per provider (DEVIATIONS 36).
4. Spec gaps recorded, not solvable in the facade: the explicit user gesture cannot be enforced; object drafts
   cannot detect duplicate JSON keys; `quote.timestamp` keeps exact seconds; no frozen vector file for A02; no
   before/after leakage comparison (5f-16).
5. Eligibility refuses fiat-quote and `v: 2` buffer invoices (`unsupported-terms`, DEVIATIONS 23) and invoices
   whose line items do not add up to the fiat total (`totals-mismatch`, DEVIATIONS 35).
6. Disclosed residuals (THREAT_MODEL 18, 19): a sink that ignores its abort signal can still write; the caller
   deadline does not abort the sink; an epoch change that no provider call samples cannot abort a delivery
   already in progress (the result is still `STALE_SESSION`); epochs must never repeat.

## Review history

- Opus review of 87c2dcba: 14 findings; fixed in 418fae58 and ee709bae (#14 typing note only).
- Independent Opus re-review of ee709bae: 7 low/info findings; fixed in 14cc9387, except preview validity vs. caller
  deadline, documented as intended (DEVIATIONS 27).
- Independent Sonnet test audit of 14cc9387: 8 evidence-strength findings (F1-F8); fixed in a81f0254.
- Independent Opus security review of 14cc9387: findings fixed in 1e65aa81 (repair packet 5).
- Independent verification of packet 5: findings N1-N7 fixed in 00a8bdee (repair packet 6).
- Independent verification of packet 6: findings R1-R4 plus re-entrant registry disposal and the parsed-URL check
  fixed in fa86d2a4 (repair packet 7).
- Independent verification of packet 7: P1-P8 ordering and re-entrancy findings (one low regression, P2) fixed in
  81b633b2 (repair packet 8); the reviewer's probes all pass.
- Independent verification of packet 8: all nine claims fixed, no cleanup leaks; verdict converged except one low
  finding (N1, wrong code for an abort after delivery). Fixed in 439af2f1 (repair packet 9) by recording each
  signal's own code rather than the suggested snapshot, which would have reported success for a preview abort seen
  before the result. Packet 9 is covered by the reviewer's probes and a regression test; it has not had its own
  independent re-review.
- Every finding was reproduced or confirmed by reading the code, fixed test-first, and the reviewer's probe
  re-run. No reviewer reviewed its own work.

## Next task

Independent human review (5f-17), then the open items above that this environment can reach. Do not activate,
wire into `apps/web` or merge.

## Continuation prompt

> Continue GhostPay P04 on branch `nodata/laughing-mccarthy-gtocg7` (draft PR djshellshoxxx/GhostPay#829, HOLD).
> Read AGENTS.md, docs/ai/STOP_WORK_20261125.md and packages/encrypted-offline-invoices/HANDOFF.md first. Own only
> `packages/encrypted-offline-invoices/**`. Keep the package dormant, reuse invoice-schema crypto unchanged, test
> first, never weaken gates. Resolve the open items above that this environment can reach, rerun the full package
> suite, dormancy test, package-map check, secret scan and browser qualification, update REQUIREMENTS.md and this
> handoff, push to the same branch and update the draft PR.
