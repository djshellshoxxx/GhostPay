# M12 — C01 bug audit

Range: `c421830afb2082118ca07a249b7d805ab302dc95..c9af874ee3c7506e65508e433573cd11277e7c8b`

## Independence caveat

The planned independent research subagent terminated with `resource_exhausted: Individual quota
reached`. This audit was performed in-session by the implementing agent and covers the same
diffs as M11 only (core-crypto, session, wallet `pollReceipt`, txGuard, vault, stealth-export).
Remaining files rely on M01–M10 test evidence (fuzz 150,000 cases, stress, Anvil, Chromium QA).

## Findings

| ID | Severity | Location | Finding | Status |
|---|---|---|---|---|
| B1 | Low | `apps/web/src/lib/wallet.ts` `pollReceipt` | Same root cause as S1: absent `logs`/`from` silently skips optional bindings (fail-open on a missing optional field). | Accepted: same as S1 (fail-closed attempt reverted; it breaks the documented optional-field contract). |
| B2 | Info | `packages/ux-vault/src/vault.ts` `mutate` | Book is validated and `live()` re-checked before persist; a delete between the check and the storage write is serialized by `serial`. No defect found. | None |

No Critical, High or Medium defects found in the files read.
