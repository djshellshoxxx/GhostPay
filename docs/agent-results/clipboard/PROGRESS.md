# Clipboard protection (#286 item 2) — progress

Branch `agent/clipboard-protection`, base main `c421830a`. Prior checkpoint heads: `29c15e03` (claim), `39345768` (D1 fix), `fa4a7233` (e2e + records; 42/42 hosted CI green on PR #874). Current commit fixes reviewer finding D2 and tightens `e2e/sensitive-clipboard.spec.ts`.

## Status of the feature on main
Already merged (#553, #668, #687): opt-in Off/30/60 s auto-clear, match-only clear (length + SHA-256 of exact UTF-16, single text/plain item, double read), generation and revision guards, serialized native writes, denied/missing API handling, wallet-backup tracking with Hide/Lock/leave clear and explicit "empty clipboard" request. All in-app copies go through `copyClipboardText` (CopyButton, SecretBackup); no other `navigator.clipboard` use in `apps/web/src`.

## Gaps found and fixed this task
- D1: a timed copy whose clear check was refused by the browser (unfocused tab when the timer fires, denied read/write) was dropped with no further attempt, so the copy stayed on the clipboard. Fix: one retry at the next activating click/keydown, revoked by any newer copy or saved preference change, never clears non-matching content.
- D2 (from independent review): `keydown` activation retry fired on non-activating keys (`Escape`, standalone modifier keys like `Shift` in `Shift+Tab`), which could consume the single retry without browser user activation. Fix: ignore `Escape` and standalone modifier keys in `onCleanupActivation` and `onActivation` while keeping synthetic `new Event('keydown')` compatibility. See FINDINGS.md.

## Milestones
- [x] claim in docs/ai/ACTIVE_WORK.md (`29c15e03`)
- [x] D1 failing tests then fix (`39345768`)
- [x] typecheck, lint, full web unit suite (`fa4a7233`; hosted CI 42/42 pass)
- [x] independent review -> D2 fix, unit red->green, 3-browser e2e, typecheck/lint (current commit)
- [x] independent re-approval of `c5f5a126`, hosted CI green (41 pass, 4 skipping), owner authorized merge
- [x] merged via PR #874, merge commit `3e4c0f77ed5d38ca5cb0a9a8969b6fc008ed2529` (2026-12-08 22:18 UTC)
