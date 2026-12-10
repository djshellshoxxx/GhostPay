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

Filled in at the exact head by the PR description and the #286 checkpoints.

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
