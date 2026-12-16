# W5 independent differential review of W1 to W4

Worker W5, 2026-12-16. Branch `tor/w5-privacy-audit`, base `main` `d428dffc57472149bf64bfced016965a972e3b7a`.
Reviewer is not the author of any reviewed branch. W5 fixed none of the code below. Every item names an owner and a change.

## Classification

Nothing here is Tor Browser evidence. W5 did not start Tor Browser. Results come from reading diffs, running each branch's
Pages artifact through the W5 audit (Chromium, synthetic data), running the W5 inventory tests against each branch, and
re-running a few cheap test files. Where a result depends on Tor Browser or a live network it is marked UNVERIFIED.

Round 2 (the last section of this file) records what changed after the four branches were remediated and what W5 changed in its
own audit. The tables above are the round 1 text and are kept as written; where a status changed, round 2 says so.

## Branches reviewed

| Worker | Branch | Head | Base | Scope |
|---|---|---|---|---|
| W1 | `tor/w1-runtime-compat` | `4d4449a63b8863844dd998dc047e622b3c206bd1` | `d428dff` | Capability probes, QR readback message, tags fail closed, scanner worker message, static help, privacy, index, spellcheck, matrix |
| W2 | `tor/w2-journal-backup` | `45aaa83c4a40443c1d7dc6127dd292376141ce9a` | `d693c7a` (PR #908 head) | Payer journal backup and restore panel, opt-in payment gate |
| W3 | `tor/w3-offline-recovery` | `6a431d2decdecd12f236bae2b28f501c256bd0e4` | `5895750` (PR #1004 head) | Offline recovery qualification harness and runbook (no production code) |
| W4 | `tor/w4-network-ux` | `8082b44b3eb359bee653e81913105e8e2df59d04` | `d428dff` | RPC retry and failure classification, slow-network and no-wallet copy, release hash once per load |

The branch for W4 is named `tor/w4-network-ux`, not `tor/w4-network-reliability`.

## Method

1. Read the full production diff of each branch against its base (`git diff <base>..<head>`), and the evidence file each
   worker wrote. Test files were read for what they assert, not run in bulk.
2. Built the lean Pages artifact for W1, W2 and W4 in a scratch checkout and ran the W5 audit on each (static, runtime,
   controls). W3 changes no production code, so there is nothing new to build.
3. Ran the W5 egress-inventory tests (`scripts/tests/network-egress-inventory.test.mjs`, `privacy-qualification.test.mjs`) against
   each branch's sources.
4. Checked each branch diff for dependency edits, edits to stopped products or FHE, new cryptography, new network calls,
   console output, and wording that overclaims.
5. Re-ran tests: W4 `packages/chain-adapters`, and the whole W3 runner (see W3 section). A merge rehearsal of W5 with W1 and W4 (typecheck and
   targeted tests) is recorded below.

## Result summary

| Severity | Count | Items |
|---|---|---|
| Critical | 0 | |
| High | 0 | |
| Medium | 5 | F-W2-01, F-W2-02, F-W2-03, F-W3-01, F-W3-02 |
| Low | 9 | F-W1-01, F-W1-02, F-W1-03, F-W2-04, F-W2-05, F-W2-06, F-W3-03, F-W4-01, X-01 |
| Info | 4 | F-W1-04, F-W1-05, F-W4-02, X-02 |

No branch adds a network request, a third-party origin, a telemetry path, a fingerprint API read, a dependency, or any edit to
a stopped product or FHE code. No branch lowers a coverage threshold or skips a test. Each worker's evidence file marks
Tor Browser behaviour as UNVERIFIED and I found no claim stronger than the evidence.

## W5 audit of each branch's Pages artifact

Same command for each: `bash scripts/pages/build-pages.sh <out>` (release mode, clean scratch tree) then
`node scripts/qualification/tor-privacy-audit/run.mjs --site <out>/site`. Chromium, synthetic canaries, not Tor.

| Branch | Artifact | Static | Static controls | Runtime | Runtime controls | Overall |
|---|---|---|---|---|---|---|
| main-equivalent (`f480df0`) | 19 files | 0 fail, 4 warn | 86 of 86 | 0 fail, 3 warn | 33 of 33 | PASS |
| W1 | 19 files, exclusions verified (387 modules) | **2 fail**, 4 warn | 86 of 86 | 0 fail, 3 warn | 33 of 33 | FAIL (see F-W1-01) |
| W2 | 19 files, exclusions verified (399 modules) | **4 fail**, 4 warn | 86 of 86 | 0 fail, 3 warn | 33 of 33 | FAIL (see F-W2-05) |
| W4 | 19 files, exclusions verified (389 modules) | 0 fail, 4 warn | 86 of 86 | 0 fail, 3 warn | 33 of 33 | PASS |

In all four runs the runtime capture shows the same 25 requests, the same final storage (`ghostpay.settings.v1` in
localStorage, the encrypted vault and the attempt journal in IndexedDB), the same download name, 0 WebSocket and 0 popup.
The two failing static results are reviewed-allowlist trips, not leaks: the audit is designed to fail on any new use of a
canvas read or any new storage name until a reviewer classifies it. The runtime scenario does not open the W2 backup panel
(it needs a populated journal), so the W2 runtime result covers the default page and not the new panel (UNVERIFIED).

## Findings

Severity: critical, high, medium, low, info. "Owner" is the party that should change it. No finding was fixed by W5.

### W1 (`tor/w1-runtime-compat`)

| Id | Sev | Where | Finding | Evidence | Remediation |
|---|---|---|---|---|---|
| F-W1-01 | Low | `packages/qr-exchange/src/readers.ts:263-290` (check), `:412` (call) | The readback check draws a synthetic 8 by 8 pattern on a fresh canvas and reads it back with `getContext('2d')` and `getImageData`. It runs only when the caller passes `verifyReadback` (CameraImporter does), the user has chosen an image, and no QR code was found. It touches no user pixels. It adds a third canvas read to the artifact, which exceeds the W5 reviewed bound of 2. In Tor Browser a script canvas read can prompt or be randomised, which is the very case this check detects. | W5 static audit of the W1 artifact: `AUD-BROWSER-API` fail for `canvas 2d getContext` and `canvas getImageData` ("used 3x, reviewed bound is 2"). Runtime: 0 fail. Source read. Native prompt behaviour UNVERIFIED (W1 lists it too). | Owner W5 and lead: when W1 merges, raise both bounds in `scripts/qualification/tor-privacy-audit/lib/policy.mjs` from 2 to 3 with the reason "synthetic readback fidelity check, after a user-chosen image gave no QR". Lead decides whether the extra read is acceptable; I judge it acceptable because the decode path already reads the canvas for the same file. |
| F-W1-02 | Low | `apps/web/src/lib/browserCapabilities/*` (393 lines in `probes.ts`, plus 3 test files) | The capability probe module is not mounted anywhere. It is absent from the built artifact (no probe reason string such as `presence-only` or `readback-blank` appears in `assets/*.js`), so it has no runtime effect. The mission requirement "capability detection is local, minimal, never transmitted" is therefore met only by tests of an unused module. The existing `browserChecks.ts` is what runs, and the probe logic partly duplicates it. Risk: drift, and an 85-test module that nothing exercises in production. | `grep` of the W1 artifact for probe strings returns nothing. W1 states this in its limitations. | Owner W1 and lead: either mount it behind an explicit user action (not at startup, since the canvas probe can prompt) or park it with a note. W1 proposes having `browserChecks.ts` use it later. No security risk. |
| F-W1-03 | Low | `apps/web/locales/en.json:41,43` (main baseline, unchanged by W1) | `app.checks.storage.unavailable` ends with "Allow site storage, or export your backups before you close the tab". `app.checks.indexeddb.unavailable` is similar. In Tor Browser at Safest, in a private window, or with strict site-data settings the user blocked storage on purpose. The text reads as advice to weaken a protection, which the mission forbids. Neither W1 nor W4 changed it. | `grep` on main and on the W1 branch: unchanged. | Owner W1 or lead: reword to "export your backups before you close the tab". Copy-only. |
| F-W1-04 | Info | `packages/qr-exchange/src/readers.ts:282-283` | If the readback check itself throws (for example a canvas memory failure), `readbackIsFaithful` returns false and the user sees "This browser is blocking or altering the pixel data" for an image that simply had no QR code. It fails toward a privacy-flavoured message, not toward a security risk. | Source read. | Optional: treat a throw inside the check as "not verifiable", the same as a context that cannot draw. |
| F-W1-05 | Info | `apps/web/help.html` and W3 `guidance.test.mjs` GUID-02 | W1's static help links `docs/user/recover-stealth-payment-keys.md` (the recovery route W3 gap G3 asks for). W3's oracle `/stealth-export-recover\|reference recovery script\|recovery script/i` still returns false on W1's text, so the W3 TODO test will keep reporting the gap as open after both merge. | Ran the regex against W1's `help.html`: false. The link target exists in the repository. | Owner W3 and lead: update the oracle after merge, or name Node.js 22 and the two packages in the help text. |

Verified correct in W1 (no finding): `privacy.html` says the direct-sweep attempt record is in localStorage and migrated once from
sessionStorage, which matches `apps/web/src/lib/sweepAttemptJournal.ts:8-12`. The new `#shared-origin` section is accurate to the
web security model. The help text says Tor Browser does not hide the public blockchain, does not ask the user to lower a
protection, and says the app does not run at Safest. The recovery guide link is disclosed as contacting GitHub. Tags now
refuse when IndexedDB is missing instead of silently keeping them in memory (`unavailableTagStore.ts`, `defaultServices.ts:23`),
which is the correct fail-closed change. The readback check keeps the exact PNG fast path and returns a found QR even when pixels
are altered. `spellCheck={false}` was added to seven text areas (attribute only; the one edit in `MerchantTemplateIssuer.tsx`
touches a normal seller component, not a stopped product). New copy is truthful and says the browser protection need not be
turned off. No new network call, console call or dependency.

### W2 (`tor/w2-journal-backup`)

| Id | Sev | Where | Finding | Evidence | Remediation |
|---|---|---|---|---|---|
| F-W2-01 | Medium | `apps/web/src/lib/wallet.ts:558` (gate), `:565` (approval await), `:601-604` (journal lock, `beforeAttemptStart`) | The payment backup gate is checked once, before the unbounded wallet approval wait and before the journal lock. It is not re-checked under the lock. The 15 minute acknowledgement window or the "fresh backup" state can lapse, or the journal can change in another tab, while the user sits at the wallet prompt, and the payment still proceeds. `beforeAttemptStart` is used only by `withdrawalJournal.ts:57`, not by the gate. | Source read of `wallet.ts` lines 552-606 and `journalBackup/gateSeam.ts`. W2 states the check runs "before any prompt" on purpose. No test drives expiry between check and send. | Owner W2: call `checkPaymentSafeguards` again inside `beforeAttemptStart` (the lock is held there, and `lockHeld: true` is already supported), keep the early check for UX. Add a test with a fake clock that expires the acknowledgement between the two. |
| F-W2-02 | Medium | `scripts/pages/build-pages.sh:115-119` | The gate flag `VITE_GHOSTPAY_PAYMENT_BACKUP_GATE=enforce` cannot reach the Pages build. The script runs the build under `env -i` and passes only `VITE_GHOSTPAY_PAGES_ORIGIN`, by design ("Caller VITE_* variables are not inherited", line 30). So for the one deployment that matters for Tor users the gate is dead code, and `W2_EVIDENCE.md` owner decision 1 says "the build flag turns it on" without saying it cannot be set there. | Read `build-pages.sh`. W5 built the W2 artifact in release mode: the panel code is present, the gate is inert. | Owner decision for the lead: allow-list this one variable in `build-pages.sh` (and add it to the artifact's `build-info.json` so a reader can see which mode shipped), or accept that the gate is a non-Pages feature. The script is outside W2's paths. |
| F-W2-03 | Medium | `apps/web/src/lib/wallet.ts:558` before `beginAttempt` | A backup taken before payment N never contains payment N's own attempt record, because the record is written after the gate passes. A Tor restart immediately after paying loses the guard for the most recent payment, and a user who pays, closes the browser and returns can pay the same invoice again. The panel shows "stale" afterwards and the gate protects the next payment, not this one. Partly stated in W2's limitations ("a snapshot of what this browser knew"). | Source read. Ordering at `wallet.ts:558-604`. | Owner W2: after a payment attempt is written, prompt "save a backup now" in the pay result, and word the panel so that "up to date" never implies the last payment is covered. Format v2 (owner decision 7) would let a restore at least detect a rollback. |
| F-W2-04 | Low | `apps/web/src/lib/journalBackup/marker.ts:17-18` | The marker (`ghostpay.journal-backup.v1`, localStorage) and the acknowledgement (`ghostpay.journal-backup.ack.v1`, sessionStorage) are unauthenticated user-interface state. Any script on the same origin can forge "backup verified" or an acknowledgement. On GitHub Pages that includes sibling sites of the same account. Those sites can already read and edit the journal, so this adds little, but the gate is a policy control and its inputs are forgeable. | Source read. | Document it beside the shared-origin text. No code change needed unless the gate is used as a hard control. |
| F-W2-05 | Low (merge-blocking) | `apps/web/src/lib/journalBackup/browserPorts.ts`, `marker.ts`; `docs/privacy/network-egress-inventory.json` (not touched by W2) | W2 adds two storage names and two form-field names with no inventory row. After W2 merges with W5, `scripts/tests/network-egress-inventory.test.mjs` test 6 fails (7 of 8 pass), and the W5 static audit fails 4 times (`ghostpay.journal-backup.v1`, `ghostpay.journal-backup.ack.v1`, and the input names `ghostpay-journal-backup-export` and `-restore`). `scripts/tests` is in the CI glob, so CI would go red. | Ran the W5 inventory tests against the W2 tree: `# tests 8 # pass 7 # fail 1` (the failing file is `journalBackup/browserPorts.ts`). W5 audit of the W2 artifact: 4 `AUD-STORAGE-INVENTORY` fails. | Owner lead (W2 and W5 coordinate): add the row below to the inventory, add the two storage names to `STORAGE_NAMES` and the two input names to `NON_STORAGE_LITERALS` in `lib/policy.mjs`. See "Proposed inventory row". |
| F-W2-06 | Low | `apps/web/src/lib/journalBackup/service.ts`, `W2_EVIDENCE.md` owner decision 4 | The default counts a backup as "checked" after an in-memory re-read, not after the user re-selects the saved file. A cancelled or blocked download cannot be observed (W1 ST-OBS-1), so "verified" can describe a file that was never saved. W2 discloses this and keeps `requireFileConfirmation` off by default. | W2 evidence, source read. | Owner decision: consider turning `requireFileConfirmation` on for Tor-oriented builds, or word the status "checked in memory; confirm the file is saved". |

Verified correct in W2 (no finding): the gate fails closed (`gateSeam.ts:49-53`: only `allow === true` passes, a throw, reject or
malformed answer refuses; with no gate installed the call returns `undefined` synchronously, so the default path is
unchanged). Only payments are gated (`payExec.ts:348`). The lock-held case is handled. The restore path caps size and checks
`file.size` before reading; the passphrase is cleared after use. The panel makes no network request and reads no
fingerprint API; the W5 runtime capture of the W2 artifact shows the same 25 requests as base. Copy says the record lives only in this
browser and that Tor Browser loses it, and does not claim safety. `W2_EVIDENCE.md` is candid: three tests were red at base
`d693c7a` and are disclosed, the unrun end-to-end specs are listed, and nothing is claimed about Tor Browser.

Cross-check with W3: W2's preflight (`journalBackup/classify.ts:21`) strips a byte-order mark and trims whitespace, so a backup saved
with a trailing newline restores in the app, but the offline reader refuses the same file (F-W3-01).

### W3 (`tor/w3-offline-recovery`)

W3 changes no production code. Its deliverable is a harness under `scripts/qualification/tor-recovery/**` and two documents.
The harness is test-only: the loopback server (`serve-loopback.mjs`) binds 127.0.0.1, serves only `GET` and `HEAD` of
`/reader.html`, checks the `Host` header against rebinding and sends no-store. The native kit holds only a synthetic
passphrase. The recovery script receives its passphrase on stdin only (`lib/recover-cli.mjs`). The runner scans its own
logs for its 20 fixture canaries. I found nothing that leaks a real secret.

| Id | Sev | Where | Finding | Evidence | Remediation |
|---|---|---|---|---|---|
| F-W3-01 | Medium | `tools/payment-journal-reader/reader.ts:105-107` (PR #1004 code, base of W3) | **Confirmed independently.** The reader passes `await file.text()` unchanged to `openJournalBackup`. A saved journal with a trailing LF or CRLF, a leading space, a byte-order mark or upper-case hex is refused with the same generic message as a wrong passphrase. This is the recovery path used when the app is unavailable (Tor New Identity, Safest), so a file the app itself accepts (F-W2 cross-check) can look corrupt. Not W3's defect; W3 found and documented it as D1 and pins current behaviour in SC-D1b. | Source read of `reader.ts`; W3 evidence SC-D1b and TODO SC-D1; W2 `classify.ts:21`. | Owner #1004: strip a byte-order mark, trim ASCII whitespace and lower-case hex before decoding. The authenticated decryption still guards integrity. Flip SC-D1 from TODO to a normal test. |
| F-W3-02 | Medium (Safest users) | `tools/payment-journal-reader/template.html` (PR #1004 code) | **Confirmed.** The reader has no `<noscript>` notice. With JavaScript off (Tor Browser Safest) the form renders and does nothing, with no message. W3's GUID-03 observed this in Chromium with JavaScript off. | W3 evidence GUID-03 and TODO GUID-04; `template.html` has no `<noscript`. | Owner #1004: add a `<noscript>` line that says the page needs JavaScript and to use another offline browser or the Node recovery script, and that Tor Browser protections need not be lowered. |
| F-W3-03 | Low | `scripts/qualification/tor-recovery/*.test.mjs` | Five known gaps (SC-05b, SC-D1, SC-05k-G2, GUID-02, GUID-04) are `todo` tests. They run and are reported by name, which is honest, but a `todo` test that starts passing is reported as a pass and nothing forces anyone to convert it, and a fix does not turn the suite red. | W3 evidence "TODO (gap, executed and reported)": 5 of 124. | Owner lead: when each gap is fixed, remove `todo` so the test guards the fix. |

Re-run by W5: the whole W3 runner (`node scripts/qualification/tor-recovery/run.mjs --out <dir>`) in a scratch checkout of
`6a431d2` after `npm run build:libs`: exit 0, `result: OK`, 124 tests, 119 pass, 0 fail, 5 todo, 0 skipped, 20 canaries checked with 0
hits in its own output, 44 evidence records. That matches W3's recorded totals exactly. Chromium 158.0.8127.88, Node v22.23.5,
strace and `unshare -rn` available on this machine. Still not Tor Browser evidence.

Checked in W3 and found sound: the runner executes with zero skipped and zero cancelled tests; the independence proof traces
sockets with `strace -f` under `unshare -rn` and includes a control (a planted `connect` returns `ENETUNREACH` and is counted)
that proves the check can fail; "New Identity" is stated to be an emulation; "separate computer" is stated to be an emulation on one
machine; the 40 journal mutations are driven in Node and not through the page, and the document says so; the runbook never
asks the user to lower a Tor Browser protection. Claims I could not reproduce are listed under UNVERIFIED.

### W4 (`tor/w4-network-ux`)

| Id | Sev | Where | Finding | Evidence | Remediation |
|---|---|---|---|---|---|
| F-W4-01 | Low | `apps/web/locales/en.json:90` (`torNetwork.noWallet.body`), `NoWalletNotice.tsx:14` | The no-wallet notice says the user can "open it in a browser that provides your wallet to pay". The invoice link carries the secret key in its fragment. Moving it to another browser that may not run over Tor exposes the link, and the new browser's network address, to every site and RPC provider it contacts, which undoes the Tor choice. The notice does add that GhostPay "cannot control how that browser or wallet connects to the network". | Source read of the locale string. | Owner W4: add that the other browser should also use Tor, or point to a wallet that works with Tor Browser, and avoid sending the full link over a channel that is not private. |
| F-W4-02 | Info | `packages/chain-adapters/src/rpc.ts:178` (`isSubmissionMethod`), `:370-371`, `:516` | Submission methods (`eth_send*`, `personal_send*`, `wallet_send*`) are never resent (`maxRetries` 0), and `outcomeUnknown` is true only when no node answered. The one submission through this client is `apps/web/src/lib/sweep.ts:684` (`eth_sendRawTransaction`), where `expectedHash = keccak256(raw)` is known before the call and `DirectSweepOutcomeUnknownError` already handles an unknown outcome. Resending identical signed bytes is idempotent, so the no-resend rule is conservative: it lowers reliability on slow circuits, not safety. A pre-send abort reports `outcomeUnknown` false. | Source read; W4 `interruptedSweep.test.ts`. | None. Optionally allow one resend of the same signed bytes after a timeout. |

Verified correct in W4: failures are classified in a closed list and the copy for an unknown submission says "Do not send it
again"; `urlKeyHint` is truthful that Tor hides the address but the key identifies the account; the backoff is bounded
(`maxDelayMs` 30 000, `maxRetryAfterMs` 30 000) and jittered with Web Crypto by default (`rpc.ts:339-355`); `computeReleaseHashOnce` caches the result per page load, keyed by the
resolved script URL, and does not cache a failure (`release.ts:115`), which reduces the 1.5 MB fetch on every Home mount (audit item
AUD-F06); `SlowHint` adds no live region of its own (`SlowHint.tsx`); the W5 audit of the W4 artifact passes with 0 static and 0
runtime failures and the same 25 requests as base; the 142 tests in `packages/chain-adapters` (3 files) pass in a scratch checkout
(`Tests 142 passed`). No new egress, no dependency edit.

### Cross-branch and process

| Id | Sev | Finding | Evidence | Remediation |
|---|---|---|---|---|
| X-01 | Low | CI does not run the qualification harnesses. `.github/workflows/ci.yml:194` runs `scripts/testnet`, `regtest`, `tests` and `agent` only. W3's 124 tests and W5's 141 tests live under `scripts/qualification/**` and would not run on a pull request. W1's change to `readers.ts` and `CreateInvoice.tsx` does reach the Tor workflow, but W2 and W4 production edits are not in its trigger paths (W1 proposes the same extension). | `grep` of `ci.yml`; W1 evidence proposal 1. | Owner lead and #916/#964: add `scripts/qualification/**/*.test.mjs` to the CI glob, and extend the Tor workflow trigger paths to `apps/web/{index,help,privacy}.html`, `apps/web/src/lib/{defaultServices,workerFactory,release,journalBackup}/**`, `apps/web/src/lib/torNetwork/**`, `apps/web/src/lib/browserCapabilities/**`, `packages/chain-adapters/**`. W5 did not edit either workflow or `scripts/qa/tor-privacy/**`. |
| X-02 | Info | Merge order. Locale files and `apps/web/src/i18n/securityKeys.ts` are changed by W1, W2 and W4 (additive; namespaces `torCompat.`, `journalBackup.`, `torNetwork.`). `docs/ai/ACTIVE_WORK.md` is changed by all five and conflicts every time. W2 and W3 are stacked on PR #908 and PR #1004, whose local history is a single shallow commit, so `git merge` reports unrelated histories and a real conflict check was not possible for them. | `git merge-tree`: W5 with W1 and W5 with W4 conflict only in `docs/ai/ACTIVE_WORK.md`; W1 with W4 merges the locale and `securityKeys.ts` files automatically. File-set overlap computed for all pairs. | Owner lead: land #908 and #1004 first, then rebase W2 and W3; resolve `ACTIVE_WORK.md` by union. |

## Merge rehearsal: W5 with W1 and W4

Scratch checkout at W5 head `0750788`, then `git merge` of `tor/w1-runtime-compat` and `tor/w4-network-ux` (docs only: the sole
conflict was `docs/ai/ACTIVE_WORK.md`, resolved by keeping the W5 side because only code was under test; the locale files and
`apps/web/src/i18n/securityKeys.ts` merged without conflict).

| Step | Result |
|---|---|
| `npm run build:libs` | exit 0 |
| `npm run typecheck` in `apps/web` | exit 0 |
| `npx vitest run` on 17 targeted paths: `src/i18n` (catalog, claims wording, security keys, privacy wording and the other i18n tests), the W1 files (`torRuntimeAssumptions`, `staticPages.tor`, `textareaSpellcheck`, `browserCapabilities`, `unavailableTagStore`, `defaultServices.storage`, `workerFactory`, `CameraImporter.readback`, `downloadBlob.cancel`) and the W4 files (`release`, `torNetwork`, `NoWalletNotice`, `SlowHint`, `Home.release`, `Settings.torNetwork`, `Pay`) | exit 0: 35 test files, 450 tests, all passed |

This shows W1 and W4 compose with each other and with W5 for compile and the targeted tests, including the i18n catalog checks
that both branches extend. It is not a full `apps/web` run (about 11 minutes) and it does not include W2, whose history cannot be
merged locally. The full suite remains UNVERIFIED for the merged tree.

## Proposed inventory row for W2 (not applied)

`docs/privacy/network-egress-inventory.json` cannot hold this row on the W5 branch, because the files it names do not exist
there and the W5 tests check that source paths exist. Apply it on the branch that merges W2.

```json
{
  "id": "journal-backup-state",
  "flows": ["payer-journal-backup", "payment-backup-gate"],
  "sourcePaths": ["apps/web/src/lib/journalBackup/marker.ts", "apps/web/src/lib/journalBackup/browserPorts.ts", "apps/web/src/components/JournalBackup.tsx"],
  "symbols": ["MARKER_KEY", "ACK_KEY"],
  "storageNames": ["ghostpay.journal-backup.v1", "ghostpay.journal-backup.ack.v1"],
  "trigger": "The person saves, checks or restores a payer-journal backup, or acknowledges a missing backup; the payment gate reads the state.",
  "destination": "None. Browser localStorage (marker) and sessionStorage (acknowledgement) only.",
  "transport": "none",
  "sensitiveData": [],
  "automatic": true,
  "authorization": "Explicit backup, restore or acknowledgement action; the gate read is automatic and local.",
  "privatePath": "Local-only. The marker and acknowledgement are unauthenticated interface state: any script on the same origin can write them.",
  "failureBehavior": "Unreadable or unavailable storage blocks the gated payment and is never waivable.",
  "profile": ["full", "lean"],
  "ownership": "W2 journal backup.",
  "status": "zero-egress"
}
```

Field names follow the existing rows; confirm the exact set against `scripts/tests/network-egress-inventory.test.mjs` when applying.

Round 2: W2 added this row itself on its own branch (`7c4fa699`, with `testPaths` and `formFieldNames` in addition to the above;
read and checked, it is accurate: the marker holds a time, a SHA-256 fingerprint, two counts and `via`, no record ids). W5 still
cannot hold it: applying that commit's diff to this branch and running the inventory test gave 7 of 8 pass and 1 failure,
`journal-backup-state: missing apps/web/src/lib/journalBackup/marker.ts` (then reverted). The audit now accepts the four W2 names
only when the inventory it is given carries that row; see Round 2.

## Proposals for the lead (not applied)

1. Raise the W5 audit bounds for canvas reads from 2 to 3 when W1 merges (F-W1-01); add the W2 storage names (F-W2-05).
2. Add `scripts/qualification/**/*.test.mjs` to the CI glob (X-01).
3. Extend the Tor Browser workflow trigger paths and harness cases (owned by #916 and #964; X-01, and W1 proposals 1 to 3).
4. Decide whether `VITE_GHOSTPAY_PAYMENT_BACKUP_GATE` may be passed into the Pages build (F-W2-02).
5. Reword the storage capability copy that says "Allow site storage" (F-W1-03).
6. Have #1004 fix D1 and G4 (F-W3-01, F-W3-02).
7. Land #908 and #1004 before W2 and W3.

## UNVERIFIED in this review

- Everything in Tor Browser, at every security level, for all four branches.
- The W2 backup panel, the W2 gate and the W4 retry and slow-network behaviour under real Tor latency. The W5 runtime
  scenario does not open the backup panel or drive wallet payments.
- W3's per-run trace counts differ between runs (W3 recorded 12810 traced lines in IND-03, the W5 re-run 12324), so a count such as
  1603 traced file accesses is a measurement of one run, not a constant. The conclusions (0 external socket attempts, 11 local
  socket calls, 0 inet sockets) were identical in the re-run. The Node permission-model run and the single-run counts were not
  individually compared.
- The full `apps/web` suite on any branch. Each worker reports its own run. W1 reports a full run (5119 tests passed, 49
  skipped, coverage 94.07 / 90.76 / 95.82 / 97.71, thresholds untouched). W5 did not repeat it.
- Whether the W2 and W3 stacked branches merge cleanly onto main (shallow history).
- Locale quality of the machine-drafted `es`, `ja` and `ar` strings (each worker states this).

## Round 2 (after remediation)

Worker W5, 2026-12-16, branch `tor/w5-privacy-audit`, runner scripts at `330fc464`. Nothing here is Tor Browser evidence: static
bytes, Chromium 158.0.8127.88 driven by Playwright 1.64.1 with synthetic canaries and a stub RPC, Node tests, and diff reading.
W5 edited no other worker's worktree. Each status below was taken from the new commits themselves (`git log`, `git diff`), not
from the workers' reports; where a worker's report and the diff differ, the diff is what is written.

### Heads reviewed

| Branch | Round 1 head | Round 2 head | New commits | Production files touched by the new commits |
|---|---|---|---|---|
| W1 `tor/w1-runtime-compat` | `4d4449a` | `71a2c93c` | 6 | `apps/web/locales/{en,es,ja,ar}.json` (2 keys), `packages/qr-exchange/src/readers.ts` (1 line plus comment), `apps/web/src/lib/browserCapabilities/index.ts` (comment only) |
| W2 `tor/w2-journal-backup` | `45aaa83` | `e9552d3d` | 6 | `wallet.ts`, `journalBackup/{gateSeam,installGate,service,records,marker,browserPorts}.ts`, `JournalBackup.tsx`, locales, `securityKeys.ts`, `docs/privacy/network-egress-inventory.json` |
| W3 `tor/w3-offline-recovery` | `6a431d2` | `b94f61a3` | 10 | `tools/payment-journal-reader/{reader.ts,normalize.ts,template.html,README.md}` (PR #1004 code), harness files under `scripts/qualification/tor-recovery/` |
| W4 `tor/w4-network-ux` | `8082b44` | `bcbed9b4` | 4 | `apps/web/locales/{en,es,ja,ar}.json` (1 key); tests and docs only otherwise |

All four worktrees were clean (`git status` empty) and no build or test process was running when the artifacts were built. No new
dependency on any branch: `git diff d428dff HEAD -- package.json package-lock.json 'apps/*/package.json' 'packages/*/package.json'`
is empty for W1, W2 and W4. W2's new `fingerprintSync` imports `@noble/hashes/sha2.js`, which `apps/web/package.json` already declares
(`2.4.0`); it is the digest the async path already used, not a new primitive.

### Artifact audit, round 2

Each artifact was built in its own scratch checkout made from `git archive` (main-equivalent: `git -C w5 archive d428dff`; W1, W2,
W4: `git archive HEAD` of that worktree), `npm run build:libs` exit 0, then `bash scripts/pages/build-pages.sh` (release mode)
exit 0, 19 files each, release exclusions verified. Then
`node scripts/qualification/tor-privacy-audit/run.mjs --site <site> [--inventory <file>] --out <dir>` (static, runtime and controls).

| Artifact | Modules | Static | Static controls | Runtime | Runtime controls | Result |
|---|---|---|---|---|---|---|
| main-equivalent `d428dff` | 386 | 0 fail, 4 warn, 81 info | 98 of 98 | 0 fail, 3 warn, 19 info | 33 of 33 | **PASS** |
| W1 `71a2c93c` | 387 | 0 fail, 4 warn, 82 info | 98 of 98 | 0 fail, 3 warn, 19 info | 33 of 33 | **PASS** (canvas reads 3x, bound 3 by marker) |
| W2 `e9552d3d`, with W2's own inventory | 399 | 0 fail, 4 warn, 85 info | 98 of 98 | 0 fail, 3 warn, 19 info | 33 of 33 | **PASS** |
| W2 `e9552d3d`, with the W5 inventory (default) | 399 | **4 fail**, 4 warn, 81 info | 98 of 98 | 0 fail, 3 warn, 19 info | 33 of 33 | **FAIL**, exactly the documented mismatch: `journal-backup-state` row not present, 4 names |
| W4 `bcbed9b4` | 389 | 0 fail, 4 warn, 81 info | 98 of 98 | 0 fail, 3 warn, 19 info | 33 of 33 | **PASS** |

Runtime capture, identical in all five runs: 25 requests with the same method and normalised path set, 2 off-site (the stub RPC and the
clicked link), 0 WebSocket, 0 popup, 0 dialog, one download named `ghostpay-keystore.json`, the same final storage
(`ghostpay.settings.v1` in localStorage, the encrypted vault and the attempt journal in IndexedDB, no cookie, cache or service worker).
The five reports were searched for the canary prefix `GPAUDIT`: 0 matches. The W2 backup panel is still not driven by the runtime
scenario (UNVERIFIED), so the W2 runtime result covers the default page.

### What W5 changed in the audit (F-W1-01, F-W2-05)

- **F-W1-01.** The canvas bound is now a per-source expectation in `lib/policy.mjs`: baseline 2 (main-equivalent), plus 1 only when
  the exact literal `READBACK_UNRELIABLE` is in the same JavaScript file as the reads. That is the error code only the qr-exchange
  readback check throws (absent from main, present four times in the W1 bundle: the message table and two throws and the UI mapping).
  A new read on a main-equivalent artifact still fails (control: third read without the marker), a fourth read fails even with the
  marker, and the marker in a comment, an identifier, a longer string, a template with a substitution or another file does not count.
  The marker is a reviewer tripwire, not authentication (stated in the policy file and in `PRIVACY_SECURITY_AUDIT.md`).
- **F-W2-05.** The four W2 names are accepted only when the inventory given to the run has the row `journal-backup-state`, zero-egress,
  listing the name under `storageNames` (the two storage keys) or `formFieldNames` (the two input names). `run.mjs` reads the inventory
  beside the runner by default and takes `--inventory <file>` for another checkout. The row was not added to this branch (its source
  paths do not exist here and the inventory test checks they do).
- Three defects in W5's own change were found by running it on the real artifacts and by new tests, and fixed before the final run:
  the marker was not counted when the minifier wrote it as a backtick literal (W1 still failed 2); the new "third read" controls
  assumed a baseline of 2 and reported two false positives on W1 (which has 3 plus the marker); the "no inventory row" control would
  have been missed on the W2 artifact audited with the W2 inventory. A control dropped by an edit slip was restored and the control
  count is now pinned at a lower bound of 98 so a drop fails a test.

### Status of every finding

"Verified" means the diff of the named commits was read. Severity is the round 1 severity.

| Id | Round 2 status | Where fixed or why open |
|---|---|---|
| F-W1-01 | **Fixed (W5)** | W5 policy, commits `6fcfe76b`, `6676299d`, `330fc464`. W1 only added a note (`3419080e`, docs). W1 artifact now PASSES, main-equivalent still passes with bound 2. Lead still decides whether the extra synthetic read is acceptable. |
| F-W1-02 | **Open (owner decision), documented** | W1 `9396c01b` adds a PARKED comment to `browserCapabilities/index.ts`; no code or import change, the module is still unmounted. Decision: mount behind a user action, or remove. |
| F-W1-03 | **Fixed on W1 only** | W1 `fea289d7`: both keys reworded in en, es, ja, ar; unit and e2e assertions updated and a new copy guard (`torCopyGuard.test.ts`). `grep` on the W4 head still shows the old English text, so it is fixed only when W1 merges. |
| F-W1-04 | **Fixed on W1, new defect N-1** | W1 `c8dae2e3`: a throw inside the readback check returns "faithful" (not verifiable). |
| F-W1-05 | **Fixed on W3 (oracle)** | W3 `lib/help-oracle.mjs` accepts a help text that links the recovery guide beside a Node.js mention. W5 ran it on both help pages: W1 `{"ok":true,"form":"links-the-guide"}`, main `{"ok":false}`. GUID-02 stays a named `todo` on W3 until W1 merges (by design: W3's `tap.mjs` and `run.mjs` now report a `todo` that passes as a STALE TODO and exit 1; read in the diff, not re-run by W5). |
| F-W2-01 | **Fixed on W2** | `201c2056`: a second check inside the journal lock (`checkPaymentSafeguardsLocked` in `wallet.ts` before `beforeAttemptStart`), fails closed (missing locked check, throw, promise or non-`true` answer all refuse), reads the journal through the locked store and recomputes the fingerprint synchronously. Same attempt kind as the early check (`input.kind` equals `attemptOptions?.kind ?? 'transaction'`), so non-payment kinds stay not-gated. |
| F-W2-02 | **Open (owner decision)** | Pages build still strips `VITE_*`; W2 did not touch `build-pages.sh` (not its path). |
| F-W2-03 | **Partly fixed, still open (Low now)** | `520e4432` adds `journalBackup.status.coverage` and rewrites `status.stale` ("does not include the latest change, such as a payment you just started"). No prompt after a payment on the pay result surface (`Pay.tsx` not touched; W2 says it is left to its owner). A user who pays and closes the browser without opening the backup panel never sees the text. |
| F-W2-04 | **Documented, no code change** | `ebb97c4d`: comments in `marker.ts` and `gateSeam.ts`, and the inventory row's `privatePath`. Not written beside the shared-origin text on `privacy.html` (that file is W1's). |
| F-W2-05 | **Fixed (W2 row, W5 policy)** | W2 `7c4fa699` (row) and W5 `c6674552` (policy). Merge result below. |
| F-W2-06 | **Fixed as wording** | `89ca176a`: "Backup checked in memory; confirm the file is saved." `requireFileConfirmation` stays off by default (owner decision stays). |
| F-W3-01 | **Fixed on W3 (PR #1004 code)** | `d1ec9b01` `normalize.ts`: one leading byte-order mark, edge ASCII whitespace and upper-case hex after the last dot are undone; prefix case and interior content are untouched, so authenticated decryption still decides integrity; file size cap raised by 1024 bytes. Tests `6abe2f7c`. |
| F-W3-02 | **Fixed on W3 (PR #1004 code)** | `d5fbbafe`: a `<noscript>` notice in `template.html` that says the page needs JavaScript, not to lower Tor Browser's level or install an extension, and to use a different browser on the same computer with the network off. It has no link, script or style. Guarded by `0b463bcf`. |
| F-W3-03 | **Fixed on W3** | `fd384c75`: open gaps name their owner and a gap that starts passing fails the run until the `todo` is removed. |
| F-W4-01 | **Fixed on W4** | `de9990aa`: the notice now says the other browser or wallet should also use Tor or a network path the user trusts, that it otherwise shows the network address to every site and RPC provider it contacts, and that the link contains a key and goes only over a private channel; in en, es, ja, ar, each pinned by a test. |
| F-W4-02 | **Closed (info)** | `bfa871cd` pins by test that a pre-aborted submission sends nothing and is not reported as unknown. Behaviour unchanged. |
| X-01 | **Open (lead)** | Neither workflow may be edited by W5 or the workers. |
| X-02 | **Open (lead)** | Merge order unchanged. The inventory JSON now changes on W2 and W5; see merge instructions. |

### Defects introduced by the remediation commits (differential review of the new commits only)

| Id | Sev | Where | Finding | Remediation |
|---|---|---|---|---|
| N-1 | Low | W1 `packages/qr-exchange/src/readers.ts` `readbackIsFaithful`, `c8dae2e3` | The catch returns `true` for every exception, including a `SecurityError` on the check's own `getImageData`. Under `verifyReadback`, the same `SecurityError` on the user's image already becomes `READBACK_UNRELIABLE`. So a browser that blocks the second read but not the first now tells the user "no QR found", which is the message this check exists to prevent in a canvas-protected browser. The new tests use `new Error('out of memory')` only; no `SecurityError` case. | Owner W1: in the catch, treat `error.name === 'SecurityError'` as unreliable and keep `true` for other errors; add the test. |
| N-2 | Info | W4 `NoWalletNotice.test.tsx`, `39a16474` | The test's negative regex was relaxed by exactly the words "private channel" and tightened elsewhere (`privacy`, `hidden`, `hides`). Justified in a comment. Not a weakening. The es, ja and ar patterns match machine-drafted text and must change with a native review. | None. |
| N-3 | Info | W2 `JournalBackup.tsx`, `520e4432` | The coverage sentence is shown only when the settled state is verified. The reader who most needs it (just paid, now stale) gets the stale sentence instead, which says the same in other words. | Covered by F-W2-03 remaining item. |

No remediation commit adds a network call, a dependency, a console call, an edit to a stopped product or FHE, a lowered threshold, a
skipped test or a weakened assertion. Sentence scan of all added lines for `anonymous`, `secure`, `complete recovery`, `guarantee`,
`untraceable`, `turn off` and "allow site storage": hits are only inside negative assertions, the copy guard's bad and good example strings, and the workers' own evidence text.

### Inventory tests against each head, with the W5 files merged in

For each of main-equivalent, W1, W2, W3 and W4: scratch checkout of the head, W5's `network-egress-inventory.test.mjs` and
`privacy-qualification.test.mjs` copied in, and W5's inventory change merged into that checkout's inventory by `git merge-file`
(base `d428dff`, 0 conflicts for all five). `node --test scripts/tests/network-egress-inventory.test.mjs scripts/tests/privacy-qualification.test.mjs`:
27 of 27 pass on all five, including W2 (round 1: 7 of 8 failed on the missing row). The W3 run first failed with
`Cannot find package 'typescript'`: the cause was a wrong symlink in W5's scratch setup (an unset shell variable), not W3; relinked, 27 of 27.
On the W5 branch itself: `node --test scripts/tests/network-egress-inventory.test.mjs scripts/tests/privacy-qualification.test.mjs scripts/pages/*.test.mjs`:
139 tests, 139 pass (unchanged).

The merge of the inventory JSON is a three-way text merge of file versions. A real `git merge` of W2 or W3 with W5 is still not
possible locally (their histories are shallow grafts), so it is UNVERIFIED that the branches merge, only that the two JSON files do.

### Merge-time instructions for the lead (F-W2-05, F-W1-01)

1. Land W5 and W2 in either order. `docs/privacy/network-egress-inventory.json` changes on both; the two edits are in different
   places and merged without conflict by `git merge-file`. `docs/ai/ACTIVE_WORK.md` will conflict: keep both claims.
2. After the merge, run `node --test scripts/tests/network-egress-inventory.test.mjs`: it must pass 8 of 8 (the W2 row's source and test
   paths exist on the merged tree).
3. Build the Pages artifact of the merged tree and run `node scripts/qualification/tor-privacy-audit/run.mjs --site <site>`. The default
   inventory is the merged one, so the four W2 names pass with no further edit. If it reports `inventory row journal-backup-state is not
   present`, the row was lost in the merge: restore it from `7c4fa699`.
4. When W1 merges, the canvas reads are 3 and the marker `READBACK_UNRELIABLE` is present, so the audit passes with bound 3. If a later
   change adds a fourth read, or removes the marker while keeping the third read, the audit fails and a reviewer must decide.
5. If W2 is audited alone from a W5 checkout, pass `--inventory <W2 checkout>/docs/privacy/network-egress-inventory.json`.

### Still open, and what is UNVERIFIED in round 2

- Open owner decisions: F-W1-02 (mount or remove the parked module), F-W2-02 (the gate flag cannot reach the Pages build), the rest of
  F-W2-03 (a prompt on the pay result surface), N-1, X-01, X-02. W2's `requireFileConfirmation` default.
- UNVERIFIED: everything in Tor Browser at every security level; the W2 panel and gate at run time; real-latency behaviour of W4's
  retries; the full `apps/web` suite on any branch or on the merged tree (W5 changed no `apps/web` file and did not run it); whether
  W2 and W3 merge onto main as git branches; the machine-drafted `es`, `ja` and `ar` strings of every worker.
