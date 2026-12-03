# P04 module handoff (encrypted-offline-invoices)

Experimental, dormant, unmerged. Fixture-only evidence. Not audited, qualified, activated or released.

## State

- Branch: `nodata/laughing-mccarthy-gtocg7` (session-designated stand-in for `future/p04-invoice-privacy-isolated`).
- Base: `origin/main` 09af80e3. Draft PR: djshellshoxxx/GhostPay#829 (HOLD, experimental).
- Commits: 87c2dcba (facade), 418fae58 (lock/preview repairs, docs, fuzz, browser harness), ee709bae (repair
  packet 3), d205628c (evidence), 14cc9387 (repair packet 4: independent re-review findings). Ownership claim: `docs/ai/ACTIVE_WORK.md`, entry dated 2026-12-03.

## Owned paths

- `packages/encrypted-offline-invoices/**` (new workspace).
- Shared files, additions only: the workspace entry in `package-lock.json`, one row in `THIRD_PARTY.md`, the
  regenerated `.claude/skills/ghostpay-package-map/PACKAGE_MAP.md` and the `ACTIVE_WORK.md` claim. Nothing else in
  the repository was changed.

## Results at 14cc9387

| Check                                                          | Result                                                    |
| -------------------------------------------------------------- | --------------------------------------------------------- |
| `npm test -w @ghostpay/encrypted-offline-invoices`             | 301/301 pass, 9 files; coverage 97.71/96.6/100/99.34      |
| `tsc --noEmit`, eslint, prettier (src, docs)                   | clean                                                     |
| `node --test scripts/tests/lean-core-reachability.test.mjs`    | 4/4 pass (package not reachable from apps/web or relayer) |
| `node scripts/agent/package-map.mjs --check`                   | current                                                   |
| `bash scripts/scan-secrets.sh`                                 | OK                                                        |
| `node packages/encrypted-offline-invoices/browser/qualify.mjs` | Chromium 158 PASS (see `browser/RESULTS.md`)              |
| Firefox, WebKit, physical devices                              | BLOCKED: not installed                                    |
| `scripts/testnet/verify-sources.test.mjs` (unrelated baseline) | fails locally: Foundry `cast` not installed               |

PR CI is red on inherited base failures from #828 (`index.html: unexpected origin or hostname`), identical on main
09af80e3 and targeted by djshellshoxxx/GhostPay#827. Not caused by this package.

## Requirements

`docs/REQUIREMENTS.md`: 18 verified, 14 partial, 5 out-of-scope, 1 blocked (5f-15 Tor/different origin),
1 missing (5f-16 before/after comparison), 1 pending (5f-17 independent review).

## Open items

1. Independent human review of the secret flow and threat model (5f-17). The AI reviews in this branch are not a
   professional audit.
2. Firefox, WebKit and physical-device qualification (A10 partial, BLOCKED here).
3. P06 (key roles) and P11 (metadata policies) exist only as local stand-ins (DEVIATIONS 2, 5).
4. Spec gaps recorded, not solvable in the facade: the explicit user gesture cannot be enforced; object drafts
   cannot detect duplicate JSON keys; `quote.timestamp` keeps exact seconds; no frozen vector file for A02; no
   before/after leakage comparison (5f-16).
5. Eligibility deliberately refuses fiat-quote and `v: 2` buffer invoices (`unsupported-terms`, DEVIATIONS 23).
   Supporting them needs a live quote/buffer check owned by the payment flow.
6. `currentSessionEpoch` and sink objects are trusted composition-root configuration; they are not defended
   against throwing getters beyond creation-time validation.

## Review history

- Opus review of 87c2dcba: 14 findings; #1 and #8 fixed in 418fae58, the rest in ee709bae (#14 typing note only).
- Independent Opus re-review of ee709bae: all claimed fixes complete except the pin cap; 7 new low/info findings.
  All fixed in 14cc9387 with regression tests, except preview validity vs. caller deadline, which is documented as
  intended (DEVIATIONS 27).

## Next task

A further independent review of 14cc9387 (different reviewer), then the open items above that this environment can
reach. Do not activate, wire into `apps/web` or merge.

## Continuation prompt

> Continue GhostPay P04 on branch `nodata/laughing-mccarthy-gtocg7` (draft PR djshellshoxxx/GhostPay#829, HOLD).
> Read AGENTS.md, docs/ai/STOP_WORK_20261125.md and packages/encrypted-offline-invoices/HANDOFF.md first. Own only
> `packages/encrypted-offline-invoices/**`. Keep the package dormant, reuse invoice-schema crypto unchanged, test
> first, never weaken gates. Resolve the open items above that this environment can reach, rerun the full package
> suite, dormancy test, package-map check, secret scan and browser qualification, update REQUIREMENTS.md and this
> handoff, push to the same branch and update the draft PR.
