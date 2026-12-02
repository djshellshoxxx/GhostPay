# Handoff: LATE-M1 scan checkpoint presence marker, split from #821 (2026-12-02)

- Branch `fix/late-m1-presence-20261202`, base main `0934ea094cb1db90293b74d2d1e9d9324e09a883`. Draft PR, not merged.
- Split out of [#821](https://github.com/djshellshoxxx/GhostPay/pull/821) after the coordinator overlap hold on #821
  (comment 7335644361: "keep scanner work separately scoped"). This branch touches no journal file and nothing #800 owns.
  The same scanner change is still inside #821; whichever is reviewed, the other drops it.
- Owner direction: presence marker approved 2026-11-27; review 7215494772 on #742 (why `a530f96a` was held).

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
    writer waits 50 ms after recording `present`, still holding the lock, before committing (localStorage propagation).
  - Any `changed` signal on the reconciliation BroadcastChannel during a scan run (any tab, older builds included) ends
    grants for the rest of that run; Cancel stops waiting for the lock. A page that saw a vault treats the scope as
    `present` until reload even if storing the marker failed.
- Withheld as before: `present`, `unknown` (older-build vault, cleared site data), read/decrypt/format failures, no Web
  Locks, no storage, a lock not granted within 10 s, a contradictory page.
- Residuals (recorded in SECURITY_FINDINGS): localStorage is not transactional across processes; an older-build tab never
  announces a first write; a browser whose IndexedDB never opened cannot record `absent`.
- LATE-L1 interplay: replay rule untouched; a granted page has no stored records, so nothing to replay; `onReorg` and
  `onUnresolvedEvidence` release any pending grant first.

Review 7336568520 (coordinator, on #822): revoking a grant used to clear it, so a page granted and then revoked while
`runScan` awaited its anchor checks saved as an ordinary checkpoint. Fixed in `5f9faeda` with `createCheckpointGate`: a
granted page stays bound to its grant until its save or the next page. Regression: `Scan.vaultPresence.test.tsx` (pauses
the RPC while the grant is held, announces activity from another tab) and the gate cases in
`reconciliationPresence.test.ts`. Not in this PR: #818's encrypted cursor path (`onCheckpoint`/`persist.save`) is not
gated by this store; the fallback must stay off there until its owners add an asynchronous commit guard.

Review 7337662680 (coordinator, on #822): a dropped granted save left later pages free to save, so a page observed
normally after storage recovered could move the cursor past the dropped page's unrecorded matches (no replay floor covers
them: they were never written to a vault). Fixed in `fd176a52`: a revoked or refused granted save latches the run's gate,
so every later save of the run is refused and reported; rewinds stay allowed and in-memory matches stay visible. The next
run resumes from the last cursor saved before that page. Regression: the two-page case in `Scan.vaultPresence.test.tsx`
(red at `f0ec2019`: cursor 50051 saved) and the latch cases in `reconciliationPresence.test.ts`, with an ordinary
two-page control.

## Checkpoint race (CKPT-L1)

Confirmed from #723's Limits, not reproduced in a browser. Not closed: `runScan` saves synchronously and a Web Lock does
not make another tab's localStorage write visible. Needs an IndexedDB-backed checkpoint under the scope lock.

## Not covered

Browsers other than Chromium under Playwright, real devices, private windows, and cleared site data beyond unit simulation.
Cross-tab races are modelled in-process (shared storage, shared lock manager), not in two real browser processes.
