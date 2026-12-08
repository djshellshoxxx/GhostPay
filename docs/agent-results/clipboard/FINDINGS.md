# Findings

## Fixed
- **D1 (medium, privacy)**: a timed auto-clear whose check was refused by the browser (document unfocused when the timer fired, which is the normal case when the user pastes into another app, or a denied read/write) was dropped silently; the copied value stayed on the clipboard indefinitely. Fix in `apps/web/src/lib/clipboardPrivacy.ts`: one retry at the next click or key press (user activation, so Firefox/Safari paste prompts are gesture-initiated), revoked by a newer copy or `cancelClipboardCleanup()`; same match-only clear rules. Tests: 5 unit tests, 1 e2e test x 3 browsers.
- **D2 (medium, browser-compat / keyboard a11y, caught by independent review)**: `keydown` retry in `onCleanupActivation` (and `onActivation` for recovery backups) fired on non-activating keys (`Escape`, standalone modifiers such as `Shift` when pressing `Shift+Tab`), which do not grant transient user activation per HTML §6.4.3 and therefore burned the single automatic retry on a guaranteed refusal. Fix in `apps/web/src/lib/clipboardPrivacy.ts`: filter `NON_ACTIVATING_KEYS` in `isActivationEvent(event)` before disarming/consuming the retry, while preserving synthetic `new Event('keydown')` compatibility. Tests: 2 red->green unit tests (`clipboardPrivacy.test.ts`), `Escape` + `Shift` + newer-content retry assertions in `e2e/sensitive-clipboard.spec.ts` x 3 browsers.

## Audit result (no further defects found)
- All in-app copies use `copyClipboardText`; no other `navigator.clipboard` or `execCommand('copy')` in `apps/web/src`.
- Only length and SHA-256 of the copied text are retained; no logging, telemetry or persisted plaintext in the module.
- Clear requires length + digest match across two reads and a single text/plain item; never writes over newer content; generation/revision guards cover races and preference revocation; capture-phase activation yields at `await clipboard.readText()` so a waking click on a `CopyButton` wins via `pendingWrites`.

## Known limits (not fixed, by design)
- Reload or tab close drops the in-memory timer; clipboard cannot safely be cleared without reading it, and an unconditional clear would erase newer content. Disclosed in `docs/privacy/clipboard-actions.md:38`.
- If the user never clicks or presses an activating key again, a refused check is never completed.
- Locking the vault does not cancel the timer of an ordinary timed copy (it only compares the digest, holds no secret); wallet backups are cleared on Lock.
- Pre-existing unrelated local timeout: `scannerCore.fuzz.test.ts` 1M-log fuzz exceeds its 180 s timeout under coverage on 2- to 4-vCPU boxes (`scripts/dev/README.md:52`), while passing in hosted CI `ts-test (web)`. Kept outside PR #874 by default unless requested.
