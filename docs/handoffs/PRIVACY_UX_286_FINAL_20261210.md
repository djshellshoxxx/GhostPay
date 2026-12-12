# #286 Privacy UX hardening: final gap, manual lock and cross-tab lock (2026-12-10 UTC)

Worker: Claude Code lead, session `01Tj2Ycy893MRmPEWEZa3okL`. Branch `claude/gifted-carson-byghco`, base main
`7886e1d22ab5ba51174d010c1f02989c06dbafd5`. Issue [#286](https://github.com/djshellshoxxx/GhostPay/issues/286).

## Inventory on the base (M0)

| # | Requirement | Status | Evidence |
|---|---|---|---|
| 1 | Global masking | Merged | #708: `lib/privacyMode.tsx`, `components/SensitiveContent.tsx`, `components/PrivacyControls.tsx`; masked content removed from DOM, attributes, form values and the accessibility tree; 30 s dual-clock reveal; e2e `privacy-mask-history.spec.ts` |
| 2 | Clipboard protection | Merged | #668, #687, #874, closeout #893; `lib/clipboardPrivacy.ts`; limits in `docs/privacy/clipboard-actions.md` |
| 3 | Wallet, account, vault and session lifecycle | Merged except the gap below | #691 (session generations, `useWalletPrivacy` cancellation, account-scoped history) and idle lock #689 (suspend/resume, freeze, back/forward restore) |
| 4 | Private history | Merged | `WalletAttempts` reveals only for the matching connected account and chain (#691), inside the global mask; no new plaintext store, no background lookup |
| 5 | Exports and notifications | Merged | #675: closed list of download names (`lib/downloadNames.ts`), public-only error and live-region text; no dynamic `document.title`; no value logging |

Gap found: the seller session had no deliberate lock (only the idle lock or a destructive wipe; `AppLockReason`
`'manual'` existed but nothing used it), and no lock reached other tabs.

## Change

- `lib/appLock.ts`: `requestAppLock()` runs this tab's lock handlers synchronously, then records a random 128-bit
  nonce under `ghostpay.app-lock.signal.v1` and posts `{ type: 'ghostpay-app-lock', signal }` on the
  `ghostpay.app-lock.v1` BroadcastChannel. `onAppLockRequest()` listens while a handler is registered: channel
  message, storage event, and a nonce comparison on `pageshow`, `focus`, `visibilitychange` and `resume` for tabs that
  were frozen or cached. One nonce acts once. Removals, clears, other keys, empty, oversized and malformed messages
  are ignored. Storage or channel failure never stops the local lock.
- `AppShell.tsx`: the idle-lock effect registers `lock('manual')`. The lock path is unchanged: generation revoked
  first (`suspendSession`), tag vault locked, views notified with the reason, shell-held matches, sweep selection and
  invoice fragment cleared, then the existing custody check (`loadedKeysRecoverable`) wipes only recoverable keys.
  Sole copies stay loaded and suspended. The reason picks reason-specific live text, wipe notice and suspended title.
- `components/LockNowButton.tsx`: header control shown only while keys are loaded and not suspended, outside every
  privacy boundary, with a described hint; focus moves to `#main` after locking.
- Ten `app.lock.*` keys, English source in the four catalogs (no native review claimed), classified in a new
  `deliberateLock` security group.
- `docs/user/privacy-masking.md`: new "Locking GhostPay in every tab" section.

No dependency, workflow, contract, network, storage-format or chain change. No stopped product touched.

## Evidence

- Red then green: `appLock.request.test.ts` (10 red on the old `appLock.ts`, then 12 after review), `App.lockNow.test.tsx`
  (6 red on the old `AppShell.tsx`).
- Full web suite at `d8873042`: 373 files / 4,970 tests passed, 49 skipped; coverage 94.04 / 90.68 / 95.83 / 97.70
  (statements / branches / functions / lines); no-coverage pass 20 tests.
- Hosted CI at `7ca75a68` (main `5517b129` merged in by a sibling session, which also corrected two e2e assertions):
  42 passed, 0 failed, 3 deploy-only or release jobs skipped, including `e2e (full)` and `e2e (lean)` running
  `e2e/lock-now-tabs.spec.ts` in Chromium. That spec's first run at `d8873042` failed on those two assertions.
- After the review fixes: 380 focused tests passed (i18n, session, tags, payment-key export, App shell, Seller keys),
  `tsc` clean, ESLint clean on the changed files.

- Hosted CI at the final head `5ae13a96`: 42 passed, 0 failed, 3 deploy-only or release jobs skipped.
- Merged on main `803cddea11fe54f4c7357660c17f4b9e41b58ca2` (tree identical to `5ae13a96`) through PR #972 under
  integration lock generation 88, acquired and released on `automation/ghostpay-integration-lock`. Hosted CI on that
  main commit: 32 of 32 passed.

## Independent review (AI-assisted, light) and disposition

No critical or high findings.

| Severity | Finding | Disposition |
|---|---|---|
| Medium | After main `e051cc00` (vault-only keys are kept), the new doc said a saved vault lets Lock now wipe keys | Fixed in `docs/user/privacy-masking.md`; the same stale claim in `session-security.md` and `troubleshooting.md` also fixed |
| Low | A failed storage write followed by focus re-locked the tab, because only the last nonce was remembered | Fixed: bounded set of recent nonces; regression added |
| Low | Interleaved delivery of two requests ran the lock three times | Fixed by the same set; regression added |
| Low | `error.session.lockedBackupOnly` said "after inactivity" after a manual lock | Fixed: reason-neutral in four catalogs; 26 assertions updated to the new text |
| Low | The frozen/cached-tab claim depends on site storage | Fixed: the doc says so |
| Low/UX | No Lock now while suspended or with only Bitcoin/Solana/TRON keys | Accepted and documented; the full-profile chain views keep their own lock |
| Nit | Nonce stays in localStorage; any same-origin page can request a lock | Accepted: random, data-free, fail-safe direction |

Routed, not changed here: `settings.lock.keysHint`, `sellerKeys.memory.body` and the `app.idle.kept` / `app.lock.kept`
"no backup yet" wording still describe a saved vault as a surviving copy, which main `e051cc00` no longer treats as
one. The fix spans four catalogs of reviewed-only security text and belongs to that change's owner.

## Deferred post-merge qualification (not run in this mission)

These remain separate qualification work and block any claim that #286 is release-qualified:

- extensive stress, fuzz and long-duration browser runs of masking, lock and clipboard lifecycles;
- high-concurrency and large-scale cross-tab runs (many tabs, real freeze/discard and back/forward cache, not
  synthetic `resume` events);
- real multi-browser runs (Firefox, Safari/WebKit, Tor Browser) of BroadcastChannel, storage events and clipboard
  permissions; current browser evidence is Chromium only;
- native-language review of all `privacyUx.*` and `app.lock.*` strings (`REVIEWED_LOCALES` is empty);
- exhaustive adversarial testing and an independent professional security audit of the privacy surfaces;
- performance and resource benchmarking of the lock and reveal listeners.
