# Tor W2 evidence: ephemeral storage, encrypted journal backup and restore, payment safeguard gate

Worker W2. Branch `tor/w2-journal-backup`. Base: PR #908 head `d693c7aab2958447b97a0e1eb2ad0729d3a24359`
(PR base `feat/c07-durable-payment-attempts`). Code verified at commit `62c84ba`; this document is committed after it.

**Read this first.** Everything below was run in jsdom (vitest) on Linux. None of it ran in Tor Browser. jsdom, Chromium
and Playwright results are not Tor evidence. Anything not run is listed under UNVERIFIED.

## What was built

Tor Browser discards site data on restart, so the payer's local record of payments it started (the attempt journal that
refuses to send the same payment twice) is lost with it. This work adds:

- An encrypted backup the user keeps outside the browser, and a restore that brings the journal back after a restart.
- A panel that says so plainly, driven by the state of the journal and of the last checked backup (never by the user agent).
- A payment safeguard gate that can hold a payment until a checked backup exists. It is installed only when the build asks.

No new dependency, contract, backend or crypto primitive. The backup format is the existing #908 portable format v1
(`attemptJournalPortable.ts`), unchanged.

## What a backup can and cannot prove

Taken from the code, not assumed. The v1 file is `salt || iv || ciphertext+tag`, with one AES-GCM tag over the whole
payload `[active[], dismissed[]]` and the domain string as AAD.

- Authenticated: the decrypted record list, as a whole.
- Not present in the format: a revision number, a manifest, an inventory, a freshness marker, a completeness marker.
  The record schema has no revision field. The "authenticated inventory" in the task premise does not exist in v1, so
  none is claimed.
- An older authentic export cannot be told apart from a newer one (rollback is undetectable).
- A wrong passphrase, tampering and a cut on a byte boundary all fail the same way (GCM `OperationError`), so the UI says
  "wrong passphrase, or the file was changed or cut short" and does not pretend to know which.
- A backup holds what this browser knew when it was made. It cannot show that nothing is missing (for example payments
  from an earlier session whose records were already gone). The panel says this in its own text (`journalBackup.limits`).
- After a Tor restart, session state is gone, so freshness is "unknown" and the state is "no checked backup".

"Verified" in this code means exactly one thing: the bytes this page produced were decrypted again in memory, validated
with the journal's own record validators, and compared equal to the journal as it was at that moment. It does not mean
the browser saved the file. A cancelled or failed download is not observable from a page, and the UI says so.

## Acceptance criteria

| ID | Status | Evidence (all jsdom unless noted) |
| --- | --- | --- |
| B2.1 notice | done | `JournalBackup.test.tsx` (15): quiet and collapsed when empty, warns and opens and is not dismissible while records exist without a checked backup, error with no forms when the journal is unavailable or unreadable, returns to a warning when records change after a backup. Status comes from journal health and the marker, never from the user agent. axe-core clean in warning, checked and error states (colour contrast disabled: jsdom has no layout). |
| B2.2 export UI | done | Passphrase field is `type=password`, `autoComplete=off`, `spellCheck=false` and is cleared after use. The download link appears only after the file was built and read back (`offers the download only after ...`). Same bytes as the checked text. Link stays alive for 10 minutes of fake time with the timer installed before the export, and is revoked only when replaced or on unmount. Clicking it changes no state. Nothing is marked exported on click. |
| B2.3 verification | done | `service.test.ts` (40): success; wrong passphrase; stale when the journal changed during or after the export; empty journal; duplicate or self-conflicting records; failed re-decrypt never trusted. `classify.test.ts` (14, real cipher): one changed hex digit at four fixed positions (first, 34th, 61st and last of the body), a tail cut on a byte boundary, truncated and non-hex bodies, version mismatch. Not an exhaustive bit-flip sweep. `browserPorts.test.ts` (6, real journal, real scrypt and AES-GCM). |
| B2.4 restore UI | done | `JournalBackup.restore.test.tsx` (18) and `browserPorts.test.ts`: file, then decrypt, then a counted preview that writes nothing, then an idempotent merge. Older data never replaces newer. Conflicts and over-capacity refuse. Oversized files are refused by size without being read. Unreadable or unavailable journal fails closed. Round trip across a simulated storage wipe with the real journal. A second restore changes nothing. |
| B2.5 gate | done, owner review | Pure policy `policy.ts` (18 tests, 2000-run property over all state combinations). Seam in its own commit `feat(gate): ... [owner-review]`. Fails closed: only a decision whose `allow` is exactly `true` passes (300-run property over arbitrary values). Inert and synchronous when nothing is installed. Enforcement is a build flag, off by default. |
| B2.6 freshness | done | Marker (fingerprint and counts, no record ids) in `localStorage`, acknowledgement in `sessionStorage`. A marker is adopted only if its fingerprint equals the journal as read now. No marker means no verified backup. Tests: `service.test.ts` "restart and marker" group, `marker.test.ts` (22). |
| B2.7 quota and interruption | partial | Marker quota and unavailable storage are classified and shown ("the browser did not keep this check"). Verified state stays valid in the page. An interrupted export stores nothing and the next one starts clean (`recovers from an interrupted export`, mutation-checked). **Gap:** the journal wraps every storage error, quota included, into one refusal, so a quota failure inside the journal's own write is reported as the generic "saved records could not be updated". Telling them apart needs a change to `duplicateAttemptJournal.ts`, which is not mine to edit. |

## Commands run and results

All run fresh at commit `62c84ba` except where noted.

| Command | Result |
| --- | --- |
| `cd apps/web && npm run typecheck` | exit 0 |
| `cd apps/web && npm run lint` | exit 0 |
| `bash scripts/scan-secrets.sh` | exit 0, "no committed env files or key material found" |
| `node scripts/i18n/check.mjs` | exit 0, 4 catalogs, 0 errors, 1025 warnings (same count as the baseline; one new warning for a too-long Spanish heading was fixed) |
| Focused: journalBackup, JournalBackup components, WalletAttempts.backup, wallet.gate, main.gate (JSON reporter) | 18 files, 215 tests, 215 passed, 0 failed |
| `npm test -w apps/web`, phase 1 (`vitest run --coverage`) | 397 files: 393 passed, 2 failed, 2 skipped. 5359 tests: 5307 passed, 3 failed, 49 skipped. The 3 failures are the pre-existing ones below. Because phase 1 failed, `&&` skipped phase 2. |
| `vitest run --config vitest.nocov.config.ts` (phase 2, run separately) | 8 files, 26 tests, all passed, exit 0 |

Baseline before any edit (same machine): typecheck pass, lint pass with 0 errors, journal-related set 20 files and 407 tests
passed, i18n check 0 errors and 1025 warnings.

Tests added: 215 across 18 files, measured with the JSON reporter:
`records` 24, `records.differential` 9, `policy` 18, `machine` 13, `classify` 14, `marker` 22, `service` 40, `browserPorts` 6,
`index` 5, `enforcement` 2, `gateSeam` 11, `installGate` 7, `i18nPolicy` 3, `JournalBackup` 15, `JournalBackup.restore` 18,
`WalletAttempts.backup` 2, `wallet.gate` 5, `main.gate` 1. (`classify` includes one test added to a file I created.)

TDD was followed per item: each new behaviour had a failing test first (watched failing for the stated reason). Mutation
checks were run against the differential merge test, the policy, the service, the component (12 mutations) and the seam (5
mutations); each mutation made a named test fail, and the code was restored after each.

## Pre-existing failures (not caused by this work)

Three tests fail identically on the pristine base `d693c7a` (checked by exporting that commit with `git archive`, linking the
same `node_modules` and built libs, and running the two files with `--coverage=false`): 3 failed, 76 passed.

- `src/views/Pay.test.tsx` "surfaces a user rejection and blocks a blind retry until explicit clearing"
- `src/features/policy/PolicyView.guard.test.tsx` "M2: after an explicit clear under Wallet attempts, the same payment can be sent on purpose"
- `src/features/policy/PolicyView.guard.test.tsx` "a deliberate ERC-20 repeat is sent after clearing both the payment and its approval"

All three clear an attempt and then send again, and the second send is still refused. That pattern is worth a look by the #908
owner: it may be a test timing race or a real defect where an explicit clear does not take effect before the next admission.
It was not investigated further and not fixed (owner paths). My branch leaves `Pay.tsx` and the policy sources identical to base.
Because the suite is red at the base, the coverage threshold check could not be evaluated (see UNVERIFIED).

## Defects found and fixed in my own work

1. The seam first used `await` unconditionally. Six existing disclosure tests failed (two as 60 s timeouts) because they read the
   disclosure request synchronously right after calling `sendViaWallet`. Fixed: the seam returns `undefined` synchronously when
   nothing is installed, and `wallet.ts` awaits only when there is something to await. A test pins the synchronous return.
2. The page-wide service started once, so a later mount could show a stale "checked" state if the journal changed while no
   panel was mounted. Fixed: every mount after the first re-reads (the payment gate itself always re-reads and was never affected).
3. An always-present empty `role="status"` line was matched first by existing tests that select by that role. Fixed with
   `aria-live="polite"` (same announcement behaviour, no role collision).
4. The first differential merge test was too weak to catch drift; it now catches all mutations tried.

## Owner decisions (proposals, defaults chosen conservatively)

1. **Gate on or off by default.** Default is off; the build flag `VITE_GHOSTPAY_PAYMENT_BACKUP_GATE=enforce` turns it on. Many
   existing end-to-end specs pay on the built app, so default-on needs an owner call and an update of those specs.
2. **Which attempts are gated.** Default `['payment']` only. Approvals, registry calls and other transactions are not gated.
3. **Waiver.** An informed acknowledgement (explicit tick) waives the gate for 15 minutes in the current browser session.
   Default allowed. Whether to allow it at all, and the length, are owner decisions. A journal that cannot be read or stored is
   never waivable.
4. **File confirmation.** Default is that an in-memory re-read counts as checked. Requiring the user to re-select the saved file
   (`requireFileConfirmation`) is implemented in the policy and off by default.
5. **Empty journal.** With the gate on, an empty journal still needs a backup or acknowledgement, because a Tor restart looks
   exactly like a fresh profile.
6. **Record counts are shown before a wallet is connected** (the panel says how many records exist). The existing attempts list
   hides accounts and hashes until the owner connects and avoids counts for unsaved hashes. Counts here are a smaller disclosure,
   but the call is the owner's; the panel does not apply the global masking mode.
7. **Format v2 (proposal only, not implemented).** A new versioned prefix with a manifest inside the AEAD payload (record count,
   maximum `createdAt`, monotonic revision) would let a restore detect a rollback to an older authentic file. Needs its own spec.

## UNVERIFIED

- Everything in Tor Browser: Standard, Safer and Safest behaviour of the panel, forms, file picker and `<a download>` of a Blob
  URL (whether it prompts, saves silently or is blocked), and the real restart-then-restore path. The native restart test belongs
  to the lead.
- Safest mode runs no JavaScript, so this app cannot run there at all. Not tested, not claimed.
- Time cost of the key derivation (scrypt) on Tor Browser and under Safer. Restore pays it twice (preview, then import).
  Measured only in jsdom.
- Whether a browser prompts, blocks or silently drops the download, and what a cancelled download looks like.
- Coverage thresholds: the suite is red at the base, so the threshold check was not evaluated. New code is covered by the tests
  above but no coverage percentage is claimed.
- End-to-end (Playwright) specs: not run. The panel adds a section to the pay page, and the existing specs were not run against it.
- Arabic, Japanese and Spanish text is machine drafted. The disclosure keys are classified critical (reviewed or English only),
  and no locale is reviewed today, so those users see English for them.

## Limitations

- A backup is a snapshot of what this browser knew. It cannot prove completeness or freshness against anything outside it.
- Rollback to an older authentic file cannot be detected (format v1).
- The journal reports quota and other storage errors as one refusal (B2.7 gap).
- The download link disappears if the journal changes after the export (the file is then out of date); creating a new backup
  brings it back.
- jsdom has no layout, so contrast and truncation were checked only by the i18n length rule and axe with contrast disabled.

## Files touched outside the owned paths

Each is additive, default-preserving and tied to a Tor requirement.

- `apps/web/src/lib/wallet.ts`: one import and a three-line block in `sendViaWallet` (the choke point; separate `[owner-review]` commit).
- `apps/web/src/main.tsx`: one import and one install call, in the same commit.
- `apps/web/src/components/WalletAttempts.tsx`: the panel is mounted next to the list, and also when the journal is empty (restore must
  be reachable after a restart). Previously the empty case rendered nothing.
- `apps/web/src/i18n/securityKeys.ts`: a `journalBackup` group of critical keys and the neutral keys, required by the exhaustive classification test.
- `apps/web/locales/{en,ja,es,ar}.json`: 58 keys in a new `journalBackup.*` namespace.
- `apps/web/src/test/journalFixtures.ts`, `apps/web/src/test/journalBackupHarness.ts`: new test helpers.
- `docs/ai/ACTIVE_WORK.md`: the claim entry.

Not edited: `duplicateAttemptJournal.ts`, `attemptJournalStorage.ts`, `attemptJournalPortable.ts`, `Pay.tsx`,
`tools/payment-journal-reader/**`, `scripts/qa/tor-privacy/**`, `.github/workflows/tor-browser-compatibility.yml`,
`package-lock.json`, any `package.json`. `downloadNames.ts` was not needed (the panel uses its own anchor so the link is never revoked on a timer).

## Proposed changes for the QA owners (not made here)

For `scripts/qa/tor-privacy/**` (#916/#964): a native restart check that creates an attempt, creates a backup, restarts Tor Browser,
restores the downloaded file and confirms duplicate refusal returns. Stable selectors: `[data-testid="journal-backup"]`, the forms
named "Create a backup" and "Restore from a backup file", and `a[download="ghostpay-payment-journal.txt"]`.

## Privacy and secrets

- No network call, user-agent read or capability probe is added: a search of the production files for `fetch`, `XMLHttpRequest`,
  `sendBeacon`, `WebSocket`, `navigator`, `userAgent` and `console` found none. The only storage use is the two lazy getters in `browserPorts.ts`.
- The passphrase is never stored, logged or rendered; tests spy on every console method and search the page text for it.
- The marker holds a fingerprint and counts only, no record ids, addresses or hashes.
- Fixtures are synthetic. No real address, key or hash is used.
