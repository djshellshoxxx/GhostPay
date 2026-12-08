# Findings

## Fixed
- **D1 (medium, privacy)**: a timed auto-clear whose check was refused by the browser (document unfocused when the timer fired, which is the normal case when the user pastes into another app, or a denied read/write) was dropped silently; the copied value stayed on the clipboard indefinitely. Fix in `apps/web/src/lib/clipboardPrivacy.ts`: one retry at the next click or key press (user activation, so Firefox/Safari paste prompts are gesture-initiated), revoked by a newer copy or `cancelClipboardCleanup()`; same match-only clear rules. Tests: 5 unit tests, 1 e2e test x 3 browsers.

## Audit result (no further defects found)
- All in-app copies use `copyClipboardText`; no other `navigator.clipboard` or `execCommand('copy')` in `apps/web/src`.
- Only length and SHA-256 of the copied text are retained; no logging, telemetry or persisted plaintext in the module.
- Clear requires length + digest match across two reads and a single text/plain item; never writes over newer content; generation/revision guards cover races and preference revocation.

## Known limits (not fixed, by design)
- Reload or tab close drops the in-memory timer; clipboard cannot safely be cleared without reading it, and an unconditional clear would erase newer content.
- If the user never clicks or types again, a refused check is never completed.
- Locking the vault does not cancel the timer of an ordinary timed copy (it only compares the digest, holds no secret); wallet backups are cleared on Lock.
- Pre-existing unrelated failure: scanner 1M fuzz timeout on 2 CPUs (see TESTS.md).
