# Handoff: LATE-M1, QA-I1, REV-I6 and the checkpoint race (2026-12-02)

- Branch `fix/journal-checkpoint-20261202`, base main `0934ea094cb1db90293b74d2d1e9d9324e09a883`. Draft PR, not merged.
  Exact head, commands and counts: see the PR body (the head moves with CI fixes; this file names the design).
- Owner direction followed: presence marker approved 2026-11-27; review 7215494772 on #742 (why `a530f96a` was held);
  #786 comment 7254093884 (QA-I1 and REV-I6).

## LATE-M1 (scan checkpoint when IndexedDB cannot open)

`apps/web/src/lib/reconciliationPresence.ts`, wired in `reconciliationVault.ts` (`createCurrentReconciliationVault`,
`authorizeCheckpointWithoutVault`, `isReconciliationStorageUnavailable`) and `views/Scan.tsx` (`onPageMatches`, gated
checkpoint store).

- Marker: `localStorage` `ghostpay.reconciliation.presence.v1.<hkdf>`, values `absent` / `present`; anything else is
  `unknown` and withholds like `present`. Never moves `present` back to `absent`.
- One exclusive Web Lock per scope, `ghostpay:reconciliation-presence:v1:<same hkdf>`:
  - `absent` is written only after an empty read repeated under the lock, and only if the slot is unset;
  - a first vault write (`expected === null`) takes the lock, records `present` (refused if the slot could still read
    `absent`), then commits; later writes restore `present` without the lock;
  - a scan page whose database cannot open (open error, blocked, or a throwing `indexedDB.open`) runs the page checks
    against an empty in-memory vault, and only for `absent` keeps holding the lock until the checkpoint is saved through
    `gateCheckpoints`. Grant lapses after 15 s (writers wait up to 30 s); a lapsed save is dropped and reported. A first
    writer waits 250 ms after recording `present`, still holding the lock, before committing (localStorage propagation).
  - Any `changed` signal on the reconciliation BroadcastChannel during a scan run (any tab, older builds included) ends
    grants for the rest of that run; Cancel stops waiting for the lock. A page that saw a vault treats the scope as
    `present` until reload even if storing the marker failed.
- Withheld as before: `present`, `unknown` (older-build vault, cleared site data), read/decrypt/format failures, no Web
  Locks, no storage, a lock not granted within 10 s, a contradictory page.
- Residuals (recorded in SECURITY_FINDINGS): localStorage is not transactional across processes; an older-build tab never
  announces a first write; a browser whose IndexedDB never opened cannot record `absent`.
- LATE-L1 interplay: replay rule untouched; a granted page has no stored records, so nothing to replay; `onReorg` and
  `onUnresolvedEvidence` release any pending grant first.

## REV-I6 (merge near the limit)

`duplicateAttemptJournal.ts`: `JOURNAL_LIMITS` = stored 128 records / 100,000 characters (unchanged, wire format
unchanged), admission 96 / 75,000 with every outstanding attempt counted as completed. Nonce and replacement writes stay
within the admission byte budget, so they cannot consume the merge headroom. A union beyond the stored limits throws `error.duplicateAttemptJournal.combinedOverLimit`;
no copy is written. Measured: worst valid record 1,024 characters, typical 423. The stored cap was not raised: an open
older tab refuses any journal over 128, so raising it needs version fencing the owner has not approved.

## QA-I1 (unreadable mirror)

No automatic replacement or reset. `diagnoseAttemptJournal()` classifies mirror, snapshot and legacy copies
(`absent | readable | invalid | over-limit | unavailable`) and `complete` (the same union a write makes, returned hashes
included), with no record data, no writes, and without creating the journal database. The Wallet
attempts panel shows `walletAttempts.blocked` (recovery steps; never "missing means unsent") and the check. Deferred
(owner decision): a destructive reset, which per the owner needs per-invoice independent chain reconciliation and a
durable deny marker; the client has no payer-side history lookup today.

## Checkpoint race (CKPT-L1)

Confirmed from #723's Limits, not reproduced in a browser. Not closed: `runScan` saves synchronously and a Web Lock does
not make another tab's localStorage write visible. Needs an IndexedDB-backed checkpoint under the scope lock.

## #800 policy test

Run unchanged on main `0934ea09`: 43 failed, 30 passed (log in the PR). Ported: the baseline cases (unreadable mirror bytes
kept, 129 stored refused, older-build submitted record blocks). Not ported, with reason: `inspectAttemptJournalMirror` and
`assertAttemptAdmission` cases (replaced by `diagnoseAttemptJournal` and the admission limits here); call-digest
enrichment and union cases (a separate behaviour: today a merge keeps the first copy's record and can drop a `txDigest`
only another copy holds; not a duplicate-payment path, not in this scope, owner to decide); unload-guard cases when the
localStorage accessor throws (separate finding candidate, not in this scope).

## Not covered

Real browsers other than Chromium under Playwright, real devices, real wallets, private windows and cleared site data
beyond unit simulation; cross-tab races are modelled in-process (shared storage, shared lock manager), not in two real
browser processes.
