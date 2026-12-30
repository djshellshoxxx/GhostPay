# Deviations and open points (@ghostpay/external-pools-railgun)

Spec: `external-pools.md` sections 3.2, 6.4. Date 2026-10-21.

## Unverified ([UNVERIFIED] in code comments and docs)

1. **The SDK glue is not built.** `RailgunWalletPort` is the boundary. No `@railgun-community/*` package is a dependency (a test asserts it). Reason: the SDK tree is large, installs a `postinstall` (no-op outside React Native, read), needs an engine, storage and network services, and the build sandbox has no route to Railgun services or testnet RPC. Effort to finish: M (engine bootstrap with artifact digest check, `populateShield`/`generateUnshieldProof`/`populateProvedUnshield` wrappers, Waku broadcaster client, `scanShields` from wallet history).
2. **Nothing ran against a Railgun testnet**: Sepolia proxy liveness, whether the deployed proxy has the master-branch ABI, PPOI node and broadcaster availability, quick-sync. The Sepolia manifest entry is `unverified` (no code hashes could be read), so `health()` returns `unknown` and entry is refused until an operator pins `codeHashes` from a trusted RPC.
3. **Shield private key derivation.** The SDK takes `shieldPrivateKey` as a hex string; the convention (keccak256 of the wallet signature over `getShieldPrivateKeySignatureMessage()`) was not verified in this run, so it sits behind `RailgunWalletPort.shieldKeyFromSignature`. The message itself is pinned (item 21).
4. **Spec section 3.2 versions are outdated**: `@railgun-community/wallet` is 11.2.0 (spec 10.9.0). Exact pins are the glue author's task; the SDK is not pinned here.
5. Unshield calldata is only decoded in tests from fixtures built with the verified ABI; no zero-knowledge proof was produced or verified (the unshield path on the real contract needs verification keys and circuits).
6. Spec's 0.25 % shield/unshield fee and the "1 hour unshield-to-origin delay" are third-party claims; the adapter reads fees on chain and treats any delay as SDK data.
7. Token blocklist (`TokenBlocklist`) on the proxy is not queried; a blocklisted token fails at the contract.

## Differences from the spec

8. Native coin: spec 6.4 uses `populateShield` for ERC-20 only as well; wrapping ETH is not implemented (`supports()` says so).
9. Notes hold no secrets (`RgNoteData`: proxy, token, tree number, position, fee); wallet keys are re-derived from the root seed through the port. The vault still stores them encrypted like every other note.
10. EP-RG-1 (engine in a worker, storage encrypted) belongs to the glue; the adapter only guarantees that the seed is lent through `SecretBox.use()` and never kept.
11. EP-VAULT-2 for Railgun depends on `scanShields` from an engine rescan (glue); if it throws, `recoverNotes` marks the scope incomplete (tested). The spec's `lost-sync` fallback is the vault's scope status, not a note state written by this adapter.
12. `ExitQuote.expiresAt` for broadcaster quotes is a 60 s clock window set by the adapter (the real broadcaster fee commitment lifetime is unknown).

## Review of 2026-12-30 (findings EP-RG-R01 to EP-RG-R15, EP-V01 to EP-V11, EP-W01 to EP-W07 and EP-X01 to EP-X07, tests in `ep-review.test.ts`)

13. `ExitResult.newState` is `exiting` after a broadcast, where the mock and Privacy Pools adapters report `exited`. `exited` is final in the vault and allows the key of the one-time address to be purged, so it needs a receipt or a rescan.
14. New dependency edge: `@ghostpay/secret-box` (workspace), used to check the root seed before it is lent out.
15. Only the status `valid` goes to a broadcaster. `unsupported` means that the wallet cannot check the status, and is refused. `@ghostpay/settlement-provider` and the texts of `@ghostpay/settlement-railgun` have a status `unsupported` with the same meaning, but the RAILGUN provider does not return it today: when the lists cannot be checked, it returns `unavailable`. The status is read again before the proof and before the hand-over, and so is the expiry of the quote.
16. A failed or missing reply after the hand-over is an unknown outcome: `executeExit` returns `exiting` with `txHash: null` instead of an error. One adapter instance gives a note to a broadcaster once. The port can throw `RELAYER_NOT_ALLOWED` when nothing left the device; only then the note stays usable.
17. `ScannedShield.spentBlock` is new. The glue must fill it from the receipt of the engine's `spendtxid`. Without it a spent note stays `pending` or `exiting` and never becomes `exited`.
18. The engine picks coins by amount (`spendsByAmount`). After an exit, the vault counts spent coins per amount and does not tie a note to one coin. Two equal notes can therefore swap their coins; the totals per amount stay right. A scan that does not return every finished or exiting note of an amount decides nothing for that amount (`external-pools` DEVIATIONS item 14).
    - The engine can also pay with coins of other amounts, although the exact coin is there. It looks for coins in one note tree at a time, and an exact coin only counts inside that tree. The last tree with coins wins if it can pay. If it holds too little, the engine starts again at the oldest tree. Source: `engine` 9.9.1, `dist/transaction/transaction-batch.js` (`createSimpleSatisfyingUTXOGroup`, a loop without a `break`) and `dist/solutions/complex-solutions.js`.

      | Exit of 1000, coins per tree | Coins that the installed engine picks |
      |---|---|
      | tree 0: 400, 600; tree 1: 1000 | 1000 |
      | tree 0: 1000; tree 1: 400, 600 | 400 + 600 |
      | tree 0: 1000; tree 1: 5000 | 5000, with 4000 as change |
      | tree 0: 400, 600; tree 1: 1000; tree 2: 5 | 400 + 600 |

      The selection code was run with stubbed balances. No full SDK run was made.
    - `executeExit` and `prepareSelfUnshield` therefore refuse a transaction that spends more than one coin or makes change (`NOTE_STATE`, before anything is signed or sent). Exit the newest notes first; then the exact coin is picked, as long as the wallet holds no private coins that this package does not list. With a broadcaster payment of 0, one change output looks like the payment and is not detected.
    - `prepareEmergencyExit` does not refuse, because it is the last way out and pays the user. Its description says when other coins are used. The next rescan then sets the notes of these coins to `exited`, which is right, and the note itself stays open with its coin. Change comes back as a private note that this package does not list; a RAILGUN wallet with the same seed shows it.
    - An exit that needs more than one transaction is refused, also as an emergency exit. It needs coins of several trees. Here too, exit the newest notes first.
19. Values that the caller passes (request, note, quote, options) are read once at the start of a call.
20. `prepareSelfUnshield` needs a `confirmed` note that this instance did not give to a broadcaster, and a quote with an expiry at most 10 minutes ahead. A quote of an earlier version, which had no real expiry, is refused. Both are checked again after the proof. The spec has no expiry for a self-sent quote. `prepareEmergencyExit` has none of these limits, because it pays the one-time address of the note.
    - Store the note with `Vault.startSelfExit` before the wallet is asked. If the user refuses in the wallet, `Vault.cancelSelfExit` makes the note usable again.
    - If the transaction reverts or its outcome is unknown, there is no way back. Keep the prepared transaction and send the same one again: it spends the same coin, so it cannot pay twice. If the app lost it, only the emergency exit is left, which pays the one-time address and not the chosen destination.
21. The one-time address signs only the text `RAILGUN_SHIELD` for the shield key. This is what `getShieldPrivateKeySignatureMessage()` returns in `wallet` 11.3.5 with `engine` 9.9.1. Any other value from the port is refused before the signer is asked. If a later SDK changes the text, this constant must change with it.

Known limits:

- The code hash pins the bytecode of the proxy, not the implementation behind it. `ChainReader` has no storage read. `@ghostpay/settlement-railgun` checks the implementation.
- Private outputs (change, broadcaster fee) of an unshield are not checked against note preimages here. `@ghostpay/settlement-railgun` does that. A wrong private output from the SDK is not detected by this package.
- The adapter does not remember that it prepared a self-sent exit, because the user may refuse to sign it. The app must call `Vault.startSelfExit` before it sends the transaction. Until then a broadcaster exit of the same note is still possible.
- If a broadcaster never submits, the note stays `exiting`. The emergency exit still works for it; a new broadcaster quote does not.
- The emergency exit needs a `verified` manifest entry and matching artifact digests. An entry that is set back to `unverified` also blocks it.
- Calls into the SDK port have no time limit, except: the status that is only shown (5 s), the ownership check of a mined shield (10 s), the reply of a broadcaster (120 s) and closing the scan (1 s). The glue must bound the others. When the ownership check runs out of time, the entropy stays in memory until the SDK call ends.
- One rescan reads at most 10,000 shields of the user and 250,000 rows in total. Above that the scan reports an error, the shields found so far are kept, and the scope stays `incomplete`, which blocks new deposits on this route.
- The swap of equal notes assumes that all of them belong to one wallet (one root seed per vault).
- `recordEntry` needs a valid clock. With a broken clock the mined shield is not recorded; a rescan finds it.

## Coverage

No file is excluded; thresholds unchanged. The glue that would need the real SDK does not exist, so there is nothing to exclude.
