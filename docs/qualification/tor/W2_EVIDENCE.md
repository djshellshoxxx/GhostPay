# Tor W2 evidence: ephemeral storage, encrypted journal backup and restore, payment safeguard gate

Worker W2. Branch `tor/w2-journal-backup`. Base: PR #908 head `d693c7aab2958447b97a0e1eb2ad0729d3a24359`
(PR base `feat/c07-durable-payment-attempts`). Code verified at commit `62c84ba`; this document is committed after it.

**Round 2 (reviewer findings F-W2-01 to F-W2-06, base red tests, coverage) is the last section, "Round 2 remediation". Where it
conflicts with the round 1 text above it, round 2 wins** (the gate is checked again under the journal lock; the default check is
worded "checked in memory"; the gate is inert on the Pages build; coverage was evaluated).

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

## Round 2 remediation

Reviewer: W5 (`W5_REVIEW_FINDINGS.md`, rows F-W2-01 to F-W2-06 and the cross-branch section). Branch `tor/w2-journal-backup`, base
`d693c7a`. Round 1 head was `45aaa83`. Everything below ran in jsdom (vitest) or Node on Linux. None of it is Tor Browser evidence.
Each finding has its own commit; each fix had a failing test first (watched failing for the stated reason) and, where noted, a
mutation check that made a named test fail before the code was restored.

| Finding | Status | Commit subject |
| --- | --- | --- |
| F-W2-01 | fixed | `fix(gate): re-check payment backup safeguards under the journal lock [owner-review]` |
| F-W2-03 | fixed in the panel; Pay.tsx result surface left to its owner | `fix(journal-backup): say a backup made before a payment does not hold it` |
| F-W2-05 | fixed (merge-blocking) | `docs(privacy): inventory the journal backup marker and acknowledgement storage` |
| F-W2-06 | fixed (default wording); `requireFileConfirmation` still off by default | `fix(journal-backup): word the default check as checked in memory, not verified` |
| F-W2-04 | documented, no code change | `docs(journal-backup): state that the marker and acknowledgement are unauthenticated` |
| F-W2-02 | owner decision (not editable here) | none |
| Base red tests | root cause found; owner decision for #908 | none |

### F-W2-01 gate re-checked under the journal lock

Finding: the gate ran once, before the approval prompt and before the journal lock, so an acknowledgement (15 minutes) or a fresh backup
could lapse, or another tab could change the journal, while the payer was at the prompt.

Fix. `sendViaWallet` now asks the gate a second time inside the journal-locked step, immediately before `beginAttempt` writes the record
(`checkPaymentSafeguardsLocked`, called in the same synchronous operation that already runs `beforeAttemptStart`; it runs first, so a
refusal wins over the caller's own guard). The early check stays for UX. Properties:

- Synchronous, because the journal operation under the lock is one synchronous step. It reads the journal through the locked store
  (`readLiveLocked(store)`), so it never asks for the lock again (this also covers `journalLockHeld` callers).
- It does not trust cached freshness. A backup is fresh only if its fingerprint equals the fingerprint of the journal read now. For that it
  needs a synchronous SHA-256: `fingerprintSync` uses `@noble/hashes/sha2.js`, which `apps/web` already depends on and imports
  (tron, btc); no new dependency, no new primitive. A property test pins it equal to the asynchronous `crypto.subtle` fingerprint.
- It re-reads the clock and the acknowledgement. It publishes nothing and notifies nobody.
- Fails closed: a throwing, missing, promise-returning or non-`allow === true` locked check refuses (`journalBackup.gate.failed`), and a gate
  installed without a locked check refuses at the lock. With no gate installed the function returns immediately: the default payment
  path does not change. The gate stays off by default.

Evidence (all jsdom, real wallet module, real browser journal and ports, a fake clock injected into the backup service):

- `wallet.gate.recheck.test.ts` (5): control that sends when nothing changes; acknowledgement that expires between the early and the locked
  check is refused with `backupRequired`, no `eth_sendTransaction`, no journal record; a journal change in another tab after a fresh backup is
  refused with `backupStale`; the last millisecond of the window still passes; no gate installed pays unchanged.
- Red first: the two refusal tests failed because the payment was sent. Mutations, each made named tests fail and the code was restored:
  remove the locked call (5 failures), use the cached freshness flag (3), use a cached acknowledgement (2).
- `gateSeam.test.ts` 22 (+11), `installGate.test.ts` 12 (+5), `service.test.ts` 47 (+7), `browserPorts.test.ts` 7 (+1, real journal lock),
  `records.test.ts` 27 (+3), `wallet.gate.test.ts` 7 (+2, and one existing test now supplies a locked check).
- Command: `cd apps/web && npx vitest run src/lib/wallet.gate.recheck.test.ts src/lib/wallet.gate.test.ts src/lib/journalBackup src/components/JournalBackup src/components/WalletAttempts.backup src/main.gate --coverage=false`
  at the final head: 20 files, 254 tests, 254 passed, 0 failed.

Note on wording of the finding: the app's own disclosure prompt waits at most `WALLET_DISCLOSURE_MS` (120 s) for a decision, so the window is
minutes, not unbounded, but a 15 minute acknowledgement can lapse inside it and the journal can change in it. The re-check closes both.

### F-W2-03 a backup never contains the payment that follows it

Finding: a backup taken before payment N cannot contain N's record (written after the gate passes); a Tor restart right after paying loses
the guard for the latest payment, and an "up to date" state could imply it is covered.

Verified, not assumed: `JournalBackup.afterPayment.test.tsx` (4, real wallet, real journal, real scrypt and AES-GCM). With a checked backup on
screen, a payment through `sendViaWallet` writes the attempt record and the panel moves to stale as soon as the journal event arrives; it
moves to stale again when the returned hash is recorded after a backup that held the request as `unknown`; and it is current again only after a
backup created after the payment. So the existing marker logic already did this; what was missing was the wording.

Changes (copy and one conditional paragraph; no change to `Pay.tsx`):

- `journalBackup.status.stale` (the line the page announces) now says the backup "does not include the latest change, such as a payment you
  just started. Save a new backup now."
- New `journalBackup.status.coverage`, shown only while a backup is current: "A backup holds only the records that existed when it was made. A
  payment you start later is not in it, so save a new backup after each payment." Never shown next to a stale state (mutation checked).
- No string says a backup covers the latest payment.

Limit: the prompt is in the backup panel, which is mounted with the wallet attempts on the pay page, registry and policy pay views. A prompt inside
the pay result itself would need an edit to `Pay.tsx` (#886/#1000), which this branch does not touch. Between the record write and the panel's next
refresh (a few milliseconds of asynchronous reads) the panel can still show the previous status; the gate re-reads and never uses that state.
Format v2 (round 1 owner decision 7) is still only a proposal.

### F-W2-05 inventory row (merge-blocking)

Added one zero-egress surface, `journal-backup-state`, to `docs/privacy/network-egress-inventory.json`: storage names
`ghostpay.journal-backup.v1` (localStorage) and `ghostpay.journal-backup.ack.v1` (sessionStorage), form-field names
`ghostpay-journal-backup-export` and `-restore`, source and test paths that exist, `transport: none`, nothing sent, and the unauthenticated-state
caveat (F-W2-04). The field set follows the existing rows and this branch's own test (main's version, 5 tests; it does not read `storageNames`).

- `node --test scripts/tests/network-egress-inventory.test.mjs`: 5 tests, 5 passed, before and after.
- Because this branch's test cannot show the W5 failure, I ran W5's local-state detector (copied logic, in a temporary untracked file, deleted
  afterwards) over this tree: without the row it lists `apps/web/src/lib/journalBackup/browserPorts.ts` as uninventoried; with the row it does not.
  The other 13 files it lists are pre-existing local-state files that W5's own rows cover; they are not mine.
- `node --test scripts/tests/*.test.mjs` (what CI runs for that directory): 349 tests, 338 passed, 0 failed, 11 skipped.
- Not done here (outside my paths, lead action): the matching `STORAGE_NAMES` and `NON_STORAGE_LITERALS` entries in W5's `scripts/qualification/**/lib/policy.mjs`.

### F-W2-06 "checked" is an in-memory check

The default status is now "Backup checked in memory; confirm the file is saved." followed by what was checked, the statement that the page cannot
see whether the browser saved the download, and how to have the page check the saved file (choose it under Restore from a backup file, then use
it as the current backup). Only that file confirmation keeps "Backup file confirmed" and a test pins that it never says "in memory".
`requireFileConfirmation` is unchanged: implemented, off by default; turning it on for Tor-oriented builds is still an owner decision. Test:
`JournalBackup.test.tsx` "words the default check as checked in memory..." (red first on the old text).

### F-W2-04 unauthenticated marker and acknowledgement

No code change. The marker (`ghostpay.journal-backup.v1`, localStorage) and the acknowledgement (`ghostpay.journal-backup.ack.v1`,
sessionStorage) are plain same-origin interface state with no signature or key. Any script on the origin can write a "backup checked" marker or
an acknowledgement; on a shared `*.github.io` origin that includes the account's other sites. Those scripts can already read and rewrite the
journal, so the exposure is small, but it means the payment gate is a guard against honest mistakes and a lapsed backup, not a hard control against
a hostile script on the origin. Do not use it as a security boundary without authenticating those two inputs. Stated in the headers of `marker.ts`
and `gateSeam.ts`, in the inventory row, and here.

### F-W2-02 the gate cannot be enabled on the Pages build (owner decision, not editable here)

**On the Pages build the payment backup gate is inert.** `scripts/pages/build-pages.sh` runs the web build under `env -i` and passes only
`VITE_GHOSTPAY_PAGES_ORIGIN` (its header says "Caller VITE_* variables are not inherited"), so `VITE_GHOSTPAY_PAYMENT_BACKUP_GATE=enforce` never
reaches the build. The panel, backup and restore code ship; the gate, including the new locked re-check, installs nothing there. No other route
exists on this branch: a committed `apps/web/.env*` file would be refused by `scripts/scan-secrets.sh`. Round 1 owner decision 1 ("the build flag turns it
on") was true for any build that sets the variable and false for this one.
Smallest proposal for the lead or the Pages owner: allow-list exactly this one variable in the `env -i` list of `build-pages.sh`, and write the mode
into `build-info.json` so a reader can see which mode shipped, or record that the gate is a non-Pages feature. I did not edit the script.

### Base red tests (investigated, not fixed; owner decision for the #908 owner)

The three tests fail at the pristine base `d693c7a` and on this branch (my branch leaves `duplicateAttemptJournal.ts`, `Pay.tsx`, `Pay.test.tsx` and
`features/policy/**` identical to base: `git diff d693c7a -- <those paths>` is empty).

- `src/views/Pay.test.tsx` "surfaces a user rejection and blocks a blind retry until explicit clearing"
- `src/features/policy/PolicyView.guard.test.tsx` "M2: after an explicit clear under Wallet attempts, the same payment can be sent on purpose"
- `src/features/policy/PolicyView.guard.test.tsx` "a deliberate ERC-20 repeat is sent after clearing both the payment and its approval"

Method (systematic debugging). Reproduced 3 of 3 isolated runs of the Pay test with the same failure, so it does not depend on test order or on machine
load. Instrumented a temporary copy of the test (deleted afterwards): after "Clear this attempt after checking my wallet" the journal mirror becomes
`[]` within 500 ms, and a further 1000 ms after the next "Send payment" click the send is still refused with "A previous wallet attempt for this action
already exists" and `eth_sendTransaction` stays at 1. So it is not a race against the asynchronous clear and not a timeout.

Root cause: a real contradiction inside #908, not an environmental flake. `clearAttempt` and the locked clear path keep a cleared **payment** in the
in-memory `dismissedPayments` map (`retainPayments`, `duplicateAttemptJournal.ts:406`, used at `:503` and `:766`), and `beginAttempt` refuses any new
attempt whose key is in that map: `duplicateAttemptJournal.ts:706`
(`if (dismissedPayments.get(store)?.some((a) => a.key === input.key)) throw new UserFacingError({ key: DUPLICATE_ATTEMPT_MESSAGE });`).
So after an explicit clear a payment can never be sent again from this store. The journal's own tests pin exactly that
(`duplicateAttemptJournal.c07.test.ts` "keeps unknown/submitted evidence across dismissal, mirror loss and restart": a cleared payment's key still
rejects `/previous/i`), while the three UI tests above (and the "Clear this attempt after checking my wallet" button wording) say an explicit clear
permits a deliberate repeat.

Confirming experiment (temporary edit to the journal, reverted, tree clean afterwards): deleting the line-706 refusal makes all three UI tests pass
and makes three journal tests fail: the two C07 "keeps ... evidence across dismissal" tests and `duplicateAttemptJournal.policy.test.ts`
"authenticates before merging into an unrelated profile and never rolls back a newer outcome" (186 passed, 3 failed over Pay, PolicyView.guard, C07 and
policy test files). The two sets of tests cannot both pass with the current semantics.

Owner decision (#908 owner, no minimal edit is safe without choosing a semantic):
(A) a cleared payment may be repeated: stop `beginAttempt` consulting `dismissedPayments` for an explicit clear (`:706`) while keeping the dismissed
evidence for status and backup, and change the C07 and policy tests; or
(B) a cleared payment keeps blocking (the journal's current and more conservative semantic): change the three UI tests and the clear button and copy,
which now promise a repeat that the journal refuses.
For a payer, (B) means the clear button does not do what it says today. I did not edit those tests or #908 files.

### Coverage (full suite)

Command, run once at the end on the final code: `cd apps/web && npx vitest run --coverage --coverage.reportOnFailure=true --reporter=default --reporter=json`.
Result: 399 files: 395 passed, 2 failed (the two base files above), 2 skipped. 5398 tests: 5346 passed, 3 failed (the three base tests above), 49 skipped.
Duration 805 s. Round 1 had 5359 tests; the difference is the tests added here.
`vitest run --config vitest.nocov.config.ts` (phase 2 of `npm test`, run separately because phase 1 is red): 8 files, 26 tests, all passed.

| Global | Result | Threshold |
| --- | --- | --- |
| Statements | 94.07% (19222/20433) | 90 |
| Branches | 90.78% (13552/14928) | 85 |
| Functions | 95.85% (3839/4005) | 90 |
| Lines | 97.76% (15322/15672) | 90 |

All four are above their thresholds; no threshold was changed or lowered. The suite is red only because of the three base tests, so `npm test -w apps/web`
as a whole still exits non-zero until #908 is fixed.

My own new and changed files (`src/lib/journalBackup/**` and `src/components/JournalBackup.tsx`, from the lcov report of the same run): lines 98.91%
(455/460), branches 93.19% (561/602), functions 96.95% (127/131). Per file, lines / branches / functions:
`JournalBackup.tsx` 99.04 / 86.27 / 100; `browserPorts.ts` 96.00 / 80.95 / 77.78; `classify.ts` 100 / 100 / 100; `enforcement.ts` 100 / 100 / 100;
`gateSeam.ts` 100 / 100 / 100; `index.ts` 100 / 100 / 100; `installGate.ts` 100 / 77.78 / 100; `machine.ts` 100 / 100 / 100; `marker.ts` 100 / 97.10 / 100;
`policy.ts` 100 / 100 / 100; `records.ts` 100 / 99.02 / 100; `service.ts` 97.48 / 89.11 / 100. The weakest are `browserPorts.ts` (14 of 18 functions)
and `installGate.ts` (7 of 9 branches). I did not analyse which lambdas and branches those are; they sit in the thin browser adapter and the optional
injected-service and environment arguments.

### Other checks at the final head

| Command | Result |
| --- | --- |
| `cd apps/web && npm run typecheck` | exit 0 |
| `cd apps/web && npm run lint` | exit 0 |
| `bash scripts/scan-secrets.sh` | exit 0, "no committed env files or key material found" |
| `node scripts/i18n/check.mjs` | exit 0, 4 catalogs, 0 errors, 1025 warnings (same as round 1) |
| `git diff d693c7a..HEAD -- package.json package-lock.json apps/*/package.json packages/*/package.json` | empty (0 bytes): no dependency change |
| `git diff --name-only d693c7a..HEAD -- scripts/qa/tor-privacy .github/workflows scripts/pages/build-pages.sh packages/external-pools scripts/qualification` | empty |

### UNVERIFIED in round 2

- Everything in Tor Browser (all security levels), including whether the locked re-check, the stale wording and the file-confirmation path behave as
  described there. jsdom has no real Web Locks interleaving across tabs; the "other tab" case writes through the same page's journal.
- The Pages build itself: not rebuilt here, so the bundle effect of importing `@noble/hashes/sha2.js` into the backup module is not measured (the module
  is already in the app through the tron and btc features and viem).
- Playwright end-to-end specs: not run.
- Machine-drafted `ja`, `es` and `ar` text for the two keys added and the two reworded here (`status.coverage`, `status.stale`, `status.verified`).
- That the three base tests need either choice A or B above: the experiment shows the contradiction, not which side the #908 owner intends.

