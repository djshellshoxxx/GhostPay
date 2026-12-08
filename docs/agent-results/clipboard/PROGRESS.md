# Clipboard protection (#286 item 2) — progress

Branch `agent/clipboard-protection`, base main `c421830a`. Checkpoint head at time of writing: `393457689e8a95c397482c05a0acb64cc79a1f78` (+ this docs commit).

## Status of the feature on main
Already merged (#553, #668, #687): opt-in Off/30/60 s auto-clear, match-only clear (length + SHA-256 of exact UTF-16, single text/plain item, double read), generation and revision guards, serialized native writes, denied/missing API handling, wallet-backup tracking with Hide/Lock/leave clear and explicit "empty clipboard" request. All in-app copies go through `copyClipboardText` (CopyButton, SecretBackup); no other `navigator.clipboard` use in `apps/web/src`.

## Gap found and fixed this task
D1: a timed copy whose clear check was refused by the browser (unfocused tab when the timer fires, denied read/write) was dropped with no further attempt, so the copy stayed on the clipboard. Fix: one retry at the next click/keydown (user activation), revoked by any newer copy or saved preference change, never clears non-matching content. See FINDINGS.md.

## Milestones
- [x] claim in docs/ai/ACTIVE_WORK.md (pushed `29c15e03`)
- [x] failing tests then fix (pushed `39345768`)
- [x] typecheck, lint, full web unit suite (see TESTS.md)
- [x] browser runs (Chromium, Firefox, WebKit), audit
- [ ] PR, CI, review
