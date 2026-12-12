# Pay attempt-journal fail-closed after offline refusal — 2026-12-12

- Branch: `fix/pay-attempt-journal-fail-closed-20261212`. Base main `803cddea11fe54f4c7357660c17f4b9e41b58ca2`. Head: see the draft PR.
- Scope: core payment safety (shared-core, allowed under the 2026-11-25 stop-work record). No stopped product touched.

## Problem
`apps/web/src/views/Pay.tsx`, `onSend` catch: `try { earlierRequest ||= paymentAttemptRecorded(invoice); } catch {}`.
If the journal is unreadable (corrupt, invalid record, storage error), `earlierRequest` stays `false`. After an offline
refusal the flow then calls `returnToReview()`, dropping the prepared payment and offering the chain check and Prepare
again, as though no wallet request could exist. Another tab's submitted payment for the same invoice may be hidden in
that journal. Finding ID: OFFLINE-JOURNAL-UNKNOWN-20261204 (first fixed in donor PRs #847 and #885).

## Fix
Track `journalUnreadable`; reset to review only when the journal was read and holds no earlier request. Otherwise the
existing error path keeps the final check and shows the storage error. One condition added; nothing else changed.

## Tests
New `apps/web/src/views/Pay.journalUnreadable.test.tsx` (synthetic fixtures only):
1. Corrupt journal + offline refusal while busy: final check stays, no Prepare/Retry, no wallet send, reconnect does not
   resume. **Fails on base `803cddea`, passes with the fix.**
2. Control, readable empty journal: still returns to review, nothing sent. Passes before and after.
3. Control, readable journal with a prior attempt: stays on the final check, nothing sent. Passes before and after.

Note: donor #885's fixture id `other-tab-attempt` fails `validAttempt` (needs a 36-char id), so its "readable-present"
control actually exercised an unreadable journal. This test uses a valid id.

## Evidence (local, this branch)
- `npx vitest run src/views/Pay.journalUnreadable.test.tsx --coverage=false`: 3/3 pass; on base, 1 fail / 2 pass.
- `npx vitest run src/views/Pay --coverage=false`: 12 files, 227 tests pass.
- `npm run typecheck -w @ghostpay/web`: pass. `npx eslint` on both touched source files: clean.
- Full `npm test -w @ghostpay/web`: see PR body for the result.
- Not run locally: e2e, other workspaces. Hosted CI decides.

## Open
- Overlap: #847 and #885 hold the same lines. Merge order is the owner's call; the later one needs a trivial rebase.
- Merge needs exact-head CI green, review, and the integration lock.
