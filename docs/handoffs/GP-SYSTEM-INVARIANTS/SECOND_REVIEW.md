# GP-SYSTEM-INVARIANTS-B: independent second review

Reviewer: Claude Fable cloud session `session_01KtKj8iDnzbSdk9hWQX5UAQ`, 2026-12-09.

**Read this next to [`FABLE_RESOLUTION.md`](https://github.com/djshellshoxxx/GhostPay/pull/937) (PR #937), not instead of it.** #937 is the specification Antigravity works from. The same mission was run a second time, in this session, from its title alone. This review covered the same six problems without sight of #937 and was compared with it afterwards. It is shorter, it ran more tests, and it read more peer PRs. Where the two differ, the difference is listed for the owner. Nothing here overrides #937.

**What this is.** Source review plus local deterministic tests on synthetic fixtures. No real browser, wallet, chain or RPC endpoint was used. It is an AI-assisted review, not an audit, and it says nothing about whether funds or privacy are safe.

**Pins (read 2026-12-09, about 12:00 UTC).** `origin/main` `1366f40c`. Stage A head `322aea16` (#925). #937 head `cbd3eaa3`. #886 head `765eb16a` (draft, conflicts with main). #906 head `0c4d98ec`. #914 `a364e421`, #885 `950112c0`, #908 `eae5cbe2`, #920 `6b07c1f9`.

## 1. The two reviews side by side

| Problem | #937 | This review | Where it stands |
|---|---|---|---|
| P1 sweep journal (`INV-C08`) | Fix before beta: own Web Lock plus IndexedDB snapshot | Accept for beta, migrate after, same target design | **Open for the owner.** Same facts in both. See section 4. |
| P2-A re-check after disclosure (`INV-C02`) | Accept: 60 s quote TTL is enforced at send | Accept, same reason | Agreed. Pinned by a test here (section 5). |
| P2-B buffer payments skip the second reviewer | Fix before beta (defence in depth) | Accept for beta | No objection to #937's fix. It is small. Priority is the C06 owner's call. |
| P3 vault unlock (`INV-C07`) | Fix: confirm the record inside the unlock. Deletion after that read is a recorded limit | Fix, and also re-read in the backup gate | **Implemented in PR #941** to #937's design plus the gate re-read. |
| P4 receipt expiry (`INV-C01`) | Fix: block time inside the full ledger window, refuse when the block time is missing | Fix: block time decides, clock only when the record has none | **Core rule already on open PR #886.** Neither review knew. #886 lacks two points of #937's WP-4 (section 2, item 1). |
| P4-B one payment, many bound receipts | New finding, fix before beta | Not examined | #937 stands. |
| P5 replacement outcome (`INV-C03`) | Fix: report a mined replacement even while the original is still served | Accept | **Withdrawn here.** #937 is right: a canonical receipt is conclusive, as it already is for the original. |
| P6 scanner pin (`FABLE-INV-06`) | Q1 recorded limit plus a resume flag. Q2 make the pin visible before beta | Accept both | No objection to #937's two changes. Q1 pinned by a test here. |

## 2. What this review adds

1. **The core of P4 is already on #886** (`feat/c01-stealth-receiving`). Its `paymentTimestampSeconds` in `receipts.ts` uses `match.announcement.blockTimestamp` for the expiry check, falls back to the clock when the scan record has none, and refuses a malformed value. It has a test in `receipts.test.ts`. Against WP-4 of #937 it lacks two points: the lower bound of the ledger window (`createdAt - 300 <= blockTimestamp`, SI-P4-a), and refusing a missing block time instead of falling back to the clock (SI-P4-b). P4-B is not in it either. Those belong on #886 or in a follow-up by its owner. A second PR that rewrites the same lines would only conflict.
2. **#886 and #906 were missing from the stage A peer check.** #886 touches 9 of the 13 cited production files, #906 touches 6. Read for this review: neither changes the P1 journal, the P2 guard order, the P5 early return or the P6 floor clamp. #886 changes P4 as above. #906 changes `parseCursor` (next item).
3. **`INV-C05` changes when #906 merges.** #906 makes a checkpoint with a malformed reorg anchor invalid as a whole, where main keeps `nextBlock` and drops the anchor. The stage A probe asserts the old behaviour and must flip with that merge. On main the case is also not reachable through the RPC adapter, which accepts only lowercase block hashes (`packages/chain-adapters/src/rpc.ts:187,308`).
4. **P3 reaches further than the unlock.** #937 confirms the record once, inside the unlock, and records a deletion after that read as a limit. That later deletion is the larger window: it lasts until a destructive action or the idle lock, and for that whole time Create invoice, the registry publish path and the policy form stay open, because their gate never read storage. Three tests in PR #941 fail on main for that reason. The fix adds the re-read to `BackupGate` (mount, focus, visibility change). On Seller keys itself the view already re-reads the vault when it mounts and on every key change.
5. **P4 was a known open product decision**, not only a defect: `docs/research/2026-11-03-claude-handoff/01-evm-payment-correctness.md` item EVM-4 asked whether an expired invoice may get a receipt for a payment made in time, and said no code change was authorised by that note alone. The owner's go-ahead of 2026-12-09 (section 3) is that decision.
6. **Two facts both reviews rely on are now tests** (`apps/web/src/test/system-invariants-b/decisions.evidence.test.ts`): a wallet disclosure wait that outlives the 60 s buffer quote sends nothing (P2-A), and a finalized unverified record below a fresh scan's start is kept uncredited and asked for again by the next resumed run (P6 Q1).

## 3. Owner decisions recorded on 2026-12-09 (this session)

| Topic | Decision |
|---|---|
| OD-1 of #937: invoice-bound receipt for a payment accepted late in the ledger | **No.** It stays refused. No receipt schema change. |
| Receipt for a payment mined before expiry, issued after expiry (EVM-4) | **Yes**, by block time: the owner approved fixing P4 as recommended. #886 already carries that rule, so nothing was opened here. |
| P3 | Fix now, in its own PR, merge when CI is green. |

## 4. Open for the owner: P1 timing

Both reviews agree on the facts. Two tabs that start a sweep in the same instant cannot move the same funds twice: a direct sweep signs with the owner's pending nonce and the chain mines one transaction per nonce, and a relayed order is for the full balance, so a second one reverts unless the address is funded again before its deadline. What can go wrong is a lost update on the single journal key. The later write wins, the other tab's hash is not recorded, and an unresolved lock for a different address can be dropped too. Worst cases: gas spent on a reverted duplicate, funds landing at the destination chosen in the second tab, and a "replaced" or "no pending sweep" status for a transaction that is still live.

Both reviews also agree on the eventual design: an own Web Lock, an IndexedDB snapshot written with `durability: 'strict'` before handoff, `localStorage` as a mirror only. #937 specifies it in full (SI-P1-a to SI-P1-f, WP-1).

They differ only on when. #937: before beta, because the approved requirement says "across tabs" and the pattern exists in the wallet journal. This review: after beta, because no funds are lost, it takes the same user starting two sweeps within milliseconds, and the change turns a synchronous API into an asynchronous one across `sweepAttemptJournal.ts`, `state.tsx`, `sweep.ts` and six call sites in a fund-recovery path. It has also not been shown in a real browser: the probe reads a harness tab built to return stale data (#937 says the same in MR-14).

If the owner accepts it for beta, this wording fits the REC-P1-03 row and the known limits:

> Sweep one address from one tab at a time. The sweep record is kept in `localStorage`, which browsers do not lock across tabs. Two tabs that start a sweep in the same instant can both sign. The network still mines at most one transaction per nonce, so the same funds cannot be sent twice; the other attempt shows as "Replaced on chain", and its hash may be missing from this browser's record. This limit has not been measured in a real two-tab browser run.

## 5. Notes per problem, beyond what #937 says

**P2-A.** `guard()` in `sendPayment` (`payExec.ts:326-332`) is the `assertCurrent` that `sendViaWallet` runs again after the disclosure resolves and again right before `eth_sendTransaction` (`wallet.ts:553-577`), and it includes `assertPreparedBufferFresh`. The stage A probe waited 30 s, inside the TTL, so it could not show the bound.

**P2-B.** A buffer payment is still checked by `assertReadyToSend`: the calldata is decoded and compared field by field with the preview, including `value` and `maxBufferWei`; the router must be the manifest router; chain, token and amounts must match the reviewed invoice. What it lacks is the second, independent decoder and its policy pass. If it is accepted for beta instead of fixed:

> A payment with a gas buffer is checked against the reviewed invoice and the preview, but not by the independent transaction reviewer, which does not decode buffer payments yet. The buffer quote is valid for 60 seconds and is re-estimated when you confirm, not again after you approve the wallet disclosure.

**P3.** PR #941 follows #937's option C: `importKeystore` asks a callback after the decrypt and before the existing abort, expiry and revision checks, and `install` sets the stored flag from the answer. No subscriber sees the keys as backed up before that. A missing, different or unreadable record still installs the keys, as unsaved and with the step-up armed. Three differences from the #937 text. The decrypted bytes are registered for immediate wipe while they wait on the read, so a suspension or wipe during it clears them at once. The backup gate re-reads storage (section 2, item 4). No new catalog string: the existing success message ("Encrypted vault unlocked. Seller keys are back in memory.") stays true, the "no backup" banner appears at once, and the Seller keys view already re-reads the vault on every key change. Still a limit after the fix: a tab that stays focused and visible is not told when another window deletes the record; that needs a cross-tab signal.

**P4.** The block time comes from the same scan record and the same RPC as the rest of the payment evidence, and the ledger already uses it to tell on-time from late, so the receipt path trusts nothing new. `docs/user/reconciliation-and-receipts.md` does not state the rule yet.

**P5.** This review first argued that an RPC which shows a mined replacement while still reporting the nonce unused is inconsistent and should not be promoted. That was too broad. `resolveSubmitted` already reports a mined original from its canonical receipt alone, without a nonce check, and the same evidence is as strong for a linked replacement. Both-pending stays `pending` in both reviews.

**P6.** If the pin is accepted as is for beta instead of made visible:

> If a payment that was verified earlier can no longer be verified, scanning starts again from its block every time until it verifies or you remove its invoice. Scans take longer and may stop before the newest block; the scan status says when it has not caught up.

## 6. Probe flips this review prepared

| Probe | Flips when | Where |
|---|---|---|
| `INV-C07` | PR #941 is on main | [`patches/INV-C07-probe-flip-after-941.patch`](patches/INV-C07-probe-flip-after-941.patch). Apply it in the same step as the merge of that main into #925. |
| `INV-C01` | #886 is on main | [`patches/INV-C01-probe-flip-after-886.patch`](patches/INV-C01-probe-flip-after-886.patch), written against #886's behaviour. It does not assert the missing-block-time case, which #886 and #937 answer differently. |
| `INV-C05` | #906 is on main | Not prepared here. |

## 7. Verification actually run

| Check | Result |
|---|---|
| Stage A `interleavings.test.ts` on `322aea16`, unpatched | 11 of 11: the handoff's evidence reproduces |
| `system-invariants-b/decisions.evidence.test.ts` on `322aea16` | 2 of 2, lint clean |
| PR #941 head `241d612f`: `session.test.ts`, `keyVault.test.ts`, `SellerKeys.test.tsx` | 106 of 106 |
| PR #941: the 12 new tests with the production files at base `1366f40c` | 10 fail, so they test the fix |
| PR #941: mutation controls | 12 of 12 killed |
| PR #941: `apps/web` unit suite with coverage, typecheck, lint, build with bundle scan, secret scan | pass: 363 files, 4,898 tests, 49 skipped (details in the PR) |
| PR #941: review by a separate agent that did not write it, reading only | no blocker |
| `INV-C07` flip, with #941's production change applied to the stage A tree | 11 of 11; the flipped probe fails without the change |
| `INV-C01` flip, with #886's `receipts.ts` change applied to the stage A tree | 11 of 11; the flipped probe fails without the change |

**Not run:** e2e and Playwright, anvil tests (no Foundry here), any real two-tab browser race, any wallet or network. CI results are in the PRs, not here.
