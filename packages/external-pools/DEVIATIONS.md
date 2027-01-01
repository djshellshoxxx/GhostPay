# Deviations and open points (@ghostpay/external-pools)

Spec: `docs/remote/privacy-specs/external-pools.md`. Date 2026-10-21.

## Interface changes against spec 6.2 (all additive or forced by implementation)

1. `recordEntry(r, q, receipt)` takes the entry quote as well as the request: the quote carries the derivation index and the pinned contract addresses that the receipt is checked against.
2. `PreparedTx` has `from` (S1, so the planner can enforce EP-PP-1 for every route) and an optional `kind`.
3. `health(chainId?)`: multi-chain adapters report per-chain state; the planner passes the chain it plans for.
4. `rootSeed` is a `@ghostpay/secret-box` `SecretBox` (spec said `SecretBytes`, which does not exist in `core-crypto`).
5. `ExitOptions.rootSeed?` and `prepareEmergencyExit(n, seed?)`: Railgun must re-derive its wallet to exit. Routes that do not need it ignore both.
6. `ExitRouteInfo.available` / `unavailableReason`: EP-3 and EP-4 are listed but disabled, as the spec's UI section requires.
7. New error codes: `STATE_UNAVAILABLE`, `SDK_OUTPUT_REJECTED`.

## Packaging

8. The pinned manifest is TypeScript (`manifest-data.ts`, parsed at import) instead of `manifest/pools.testnet.json`; the schema is the spec's, with `status: 'verified' | 'unverified'` added. An `unverified` entry makes adapters report lifecycle `unknown`, so entry is refused. **Both shipped entries are `unverified`**: no Privacy Pools Sepolia address was found in primary sources, and Railgun's Sepolia code hashes could not be read (no RPC egress in the build sandbox).
9. Manifest addresses are validated as EIP-55 and normalised to checksum form. The two Railgun Sepolia addresses copied from `shared-models` pass that check (a transcription check, not a liveness check).
10. No dependency on `@ghostpay/core-crypto`: `destination: 'derive-fresh'` is accepted by the type but deriving a fresh address is the caller's job (core-crypto belongs to the web wiring). `@ghostpay/secret-box` is used for the vault key and the root seed.
11. EP-GEN-2 is enforced by a source-scan test (`reader.test.ts`: no `fetch(`, `XMLHttpRequest`, `WebSocket`, `sendBeacon`, `process.env` in non-test source) instead of an eslint `no-restricted-globals` rule, because the root `eslint.config.js` is not editable from this lane.
12. The vault implements scrypt + AES-GCM itself (same parameters as `apps/web/src/lib/keystore.ts`); `@ghostpay/secret-box` has no encryption, it only holds the derived key. Records are bound to the vault id and logical key through AAD; storage key names are hashes.
13. `asHex(s)` exists because typed eslint (`no-unnecessary-type-assertion`) and `tsc` disagree about `` `0x${...}` as Hex ``: removing the cast (what `--fix` does) breaks `tsc`.

## Spec items not delivered here

- EP-SUP-1 `THIRD_PARTY.md` generator and GPL fail-closed check; EP-SUP-2 bundle test on `apps/web` (not our directory); EP-SUP-3 CI step; EP-SUP-5 provenance check.
- Test plan item 6 (`scripts/measure-pool-crowd.ts`) and item 7 (runbook with screenshots).
- EP-INT-2 `toSweepOrder`: documentation only, as the spec says.
- EP-3 and EP-4: slots in `EXIT_ROUTE_INFO` only.
- No Solidity is authored in these packages, so `forge fmt`, Slither and Echidna do not apply to them. Contracts used in tests are upstream code compiled outside the repo.

## Review of 2026-12-30 (findings EP-R20 to EP-R27, EP-V01 to EP-V13, EP-W01 to EP-W07 and EP-X01 to EP-X07, tests in `ep-review.test.ts` and `equal-notes.fuzz.test.ts`)

14. `recoverNotes` moves a stored note forward when the chain shows a later state (`pending` to `confirmed`, `exiting` to `exited`). It never moves a note back, out of a final state, or on a different amount.
    - A deposit or an exit counts only with enough blocks on top: 12 on a public testnet, 1 on the local chain (`RecoveryOptions.minConfirmations` can raise this, not lower it). A final state allows the key of the one-time address to be purged, so it must not come from a block that can still be reorganised away. Without a known chain head no stored note moves.
    - Notes do not carry the block of their exit. For a new final state the adapter is scanned a second time with `toBlock` at the newest settled block. Adapters must ignore every event after `toBlock`. Privacy Pools does; the mock and the RAILGUN adapter do since this review.
    - A note that is new to the vault is stored as `pending` until its events are deep enough. On the local chain 31337 it is stored as found, except on a `spendsByAmount` route.
    - `ExternalPoolAdapter.spendsByAmount` (RAILGUN): the wallet picks coins by amount, so an exit of one note can spend the coin of an equal note. The rescan then finishes as many equal notes as there are spent coins, first the ones that are being exited. A note that is new to the vault and whose coin is spent is stored as `pending` first, so that it does not use up the coin that an exit spent.
    - On such a route `recoverNotes` adds the addresses of the stored notes to the scan, so the caller cannot leave one out. The RAILGUN adapter compares them on the device; no request carries them.
    - If an equal note that is `exiting` or finished is still missing from the scan, nothing is finished for that amount. A scan that was interrupted reports its error. A scan without an error names the open exits in `RecoveryReport.notices`; deposits stay allowed. This can last for good when the chain lost the note, for example after a restart of the local chain 31337. Use a new vault then.
    - If a full scan shows more unspent coins of an amount than open notes, it reports an error with the ids of the finished notes, and the scope is `incomplete`. One of these notes still holds money, for example in a vault from an earlier version. The vault stores the ids (`Vault.heldNotes`) and `purgeSigner` keeps the keys of their one-time addresses. The emergency exit works for a finished note. If the key of one of them is already gone, use another one of the list.
    - Only a scan that can decide the amount takes this report back: no error, up to the newest settled block, every stored note of the amount returned, and the spend deep enough. Every other scan keeps the error, the block on deposits and the keys. The error can also appear for a short time when the app finished a note from a receipt and the scan does not see the spend yet.
    - An exit that is paid with coins of other amounts is not covered; see `external-pools-railgun` DEVIATIONS item 18.
    - Notes found before a scan error are kept, and the scope stays `incomplete`. A scan that contradicts a known note (amount, asset, depositor) is reported and also leaves the scope `incomplete`.
    - The text of a foreign error is not stored or returned, only a fixed text with a diagnostic code.
15. `reduceSettlementState` and `canAttemptSubmission` refuse a stored state whose transaction hashes do not fit its phase, and any extra key.
16. `redactProviderError` treats a refused, cancelled or reverted request as final, whatever the HTTP status or the rest of the text says. It also looks at up to four nested causes.
17. `planRoute` reads the request once and returns a frozen copy of the entry quote. That copy is the one that was checked.
18. `MockOperatorDown` extends `ExternalPoolError` (`STATE_UNAVAILABLE`), because its text is written here.
19. `Vault.startSelfExit` stores a note as `exiting` for a transaction that the user sends. `Vault.cancelSelfExit` is the only way back to `confirmed`. It needs the error of the wallet with the refusal code (`4001` or `ACTION_REJECTED`). It refuses an exit that was stored with `setState`, because a broadcaster may have it. It also refuses a revert, a timeout and a lost connection. The calldata of a reverted transaction is public, so anyone could still send it; a new exit next to it could pay twice with the coin of an equal note.

## Open points

- `restoreVaultSnapshot` has no time limit for the validator of the caller. A validator that never settles keeps the staging vault unlocked in memory.
- The settlement state machine cannot follow a replacement transaction (fee bump): the new hash conflicts with the recorded one and the state stays unresolved until the app handles it.
- The settlement state machine has no event for a transaction that reverted or was never mined. Such an attempt stays `submitted` or `uncertain` for good, which blocks a second submission. The app must close it outside the state machine and start a new attempt id.
- `redactSensitiveText` is best effort. Prefer a fixed message. It reads the text twice, with every character outside printable ASCII as a gap and as nothing, and removes what either reading finds. It does not find wallet words that are separated by other signs (`|`, `*`, `=`, HTML tags), a secret that is only visible when one invisible character is a gap and the next one is nothing, a key in a query string without a path (`host?key1=...`), `wrong password <value>`, or `seed is <value>`.

- Vault records are only as safe as the passphrase (minimum 10 characters, scrypt 2^17 by default; tests use 2^14).
- `Vault.putNote` refuses to move a note to an earlier state, so a stale writer cannot undo `exited` or `ragequit`; two concurrent writers are not serialised (single-page assumption).
- `lintExit` and `adviseExit` are heuristics. Empty linter output is not a privacy statement.
- Coverage: no file is excluded; see `vitest.config.ts` (unchanged, thresholds 95/90/95/95).
