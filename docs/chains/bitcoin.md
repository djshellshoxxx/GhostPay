# Bitcoin (BIP-352 silent payments)

Researched 2026-10-21. Code: `packages/btc-silent-payments` (engine), `apps/web/src/features/btc` (UI), `scripts/regtest` (local node). Proof of concept, unaudited, **mainnet disabled** (`BTC_NETWORKS` in `features/btc/network.ts`).

| Network | id | silent payment HRP | regular HRP | enabled |
|---|---|---|---|---|
| testnet4 | `testnet4` | `tsp` | `tb` | true |
| signet | `signet` | `tsp` | `tb` | true |
| regtest (local) | `regtest` | `tsp` | `bcrt` | true |
| mainnet | `mainnet` | `sp` | `bc` | **false** |

Genesis hashes (used to refuse a server on the wrong network; mainnet's is always refused) were read from Bitcoin Core `src/kernel/chainparams.cpp` on master, retrieved 2026-10-21 via raw.githubusercontent.com: testnet4 `00000000da84f2ba...a8bf043`, signet `00000008819873e9...bee1ef6`, regtest `0f9188f13cb7b2c7...6e2206`, mainnet `000000000019d668...a8ce26f` (full values in `network.ts`).

## How the web feature works

1. **Wallet**: random 32-byte seed -> BIP-32 paths `m/352'/1'/0'/{1',0'}/0` (`silentPaymentKeysFromSeed`, coin type 1 on every test network). The seed is never stored and stays hidden until "Show backup seed"; it hides again after 60 s or as soon as the tab is hidden, and copying it takes a second click after a clipboard warning. Hiding, automatic hiding, Lock, the app lock and leaving the view empty the clipboard if it still holds the backup, and leave anything copied since alone. When the browser does not let GhostPay check or clear the clipboard at the time (for example when the app locks itself while you are away), GhostPay leaves it unchanged, says so, and tries once more at your next click or key press in the page; you can also choose **Empty clipboard**, which removes whatever the clipboard holds. A delay chosen in Settings (30 or 60 seconds) adds a timed check. Clipboard history and synced copies may remain. Keys live in React state and are dropped on "Lock" or when you leave the view.
2. **Receive**: `tsp1...` address, `bitcoin:?sp=<addr>[&amount=<btc>]` link and QR, with payer instructions.
3. **Scan**: needs an Esplora-compatible server URL (user supplied; no public server is hard-coded because none could be verified from the build environment). `EsploraTweakSource` downloads each block's transactions (`/block/:hash/txs/:start`, 25 per page), computes the BIP-352 tweak `input_hash*A` locally and feeds the package scanner. The server sees block heights and anything you broadcast; it never sees keys. By default spent outputs are detected locally from the scanned blocks' inputs and no outpoint is sent. Per-outpoint spend checks (`/tx/:txid/outspend/:vout`) happen only if you explicitly enable the provider spent check (required for a light oracle scan). Before scanning, the app loads and rechecks a header chain anchored to the pinned genesis block of the network (linkage, proof of work, difficulty rules, timestamps, versions, and the most cumulative work among the branches the server supplies), and every scanned block's hash must match that chain at its height, also when the scan starts later than genesis. If the header check fails, nothing is scanned. In a full scan each block's transactions are also checked against its header's Merkle root and witness commitment; a light oracle scan checks proofs for matched transactions only. This is header validation, not SPV or full validation: proof of work is cheap on test networks, so a malicious server can still mine blocks of its own with an invented payment in them, or withhold a heavier chain. It can also hide payments (denial of service) or lie about spent state, but cannot spend funds. At most 500 blocks per run. A full scan is heavy; an optional BlindBit oracle (HTTP or HTTPS gRPC-Web) can cross-check a full scan or serve a light scan, see [the user guide](../user/bitcoin-silent-payments.md).
4. **Sweep**: select outputs, enter destination (regular or `tsp1`) and a fee rate. `previewSweep` computes fee/vsize/amount without touching keys, the review card shows inputs, fee, amount and destination, and the sign button stays disabled until the user ticks the confirmation box. `signSweep` signs with the software key (BIP-341 key path), verifies every signature, and aborts if fee or size differ from what was reviewed. Broadcast is a separate explicit click.

## Fees, dust, RBF

- **Fee = ceil(rate x vsize)**. The package computes the exact vsize: about 10.5 vB fixed + 57.5 vB per P2TR key-path input + 31 vB per P2WPKH output / 43 vB per P2TR output. A one-input sweep to a `tsp1` or P2TR destination is about 111 vB.
- The app has **no fee oracle**; the user types sat/vB (the Esplora `/fee-estimates` call exists in the client but is not shown yet). Rates above 50 sat/vB, or a fee above 10% of the swept amount, show a warning. The package refuses rates above 10 000 sat/vB and fees above half the input when over 10 000 sats.
- **Dust**: package default 546 sats (the conservative P2PKH figure) for any output; a sweep whose net amount is below it is refused. Real policy dust thresholds depend on output type and the node's `dustrelayfee` (UNVERIFIED here: check the node version's docs). Sweeps have no change output; the "no change" shortcut avoids dust change.
- **Minimum relay fee**: default `minrelaytxfee` has changed between Bitcoin Core versions (historically 1 sat/vB, lowered in newer releases). UNVERIFIED for the version you run; on testnet4/signet check your node. Regtest here uses `-fallbackfee=0.0002`.
- **RBF**: all sweeps signal BIP-125 (`nSequence` 0xfffffffd). Newer Bitcoin Core versions default to full-RBF regardless of signalling (UNVERIFIED which version; check release notes). There is **no fee-bump UI yet**. To replace a stuck sweep, re-scan, select the same inputs and sweep with a higher fee rate: because the same inputs and recipient give the same derivation, the output key is unchanged and only the amount differs. Replacement with different inputs changes silent-payment output keys, so the transaction must be rebuilt (never edit bytes).
- A sweep to a silent payment address derives the output from the spent inputs; the exact output key is therefore not known until signing and is not shown in the review.

## Regtest

See `scripts/regtest/README.md`. The bitcoind image could not be downloaded in the build environment (bitcoincore.org is blocked and Core releases are not on GitHub), so the compose file takes a version and SHA-256 from you. Automated tests use an in-memory mock Esplora with real BIP-352 fixtures. On November 9, 2026, `scripts/regtest/e2e.mjs` and the web feature's live test ran successfully against Bitcoin Core 31.1 in regtest mode. That run did not use the Docker compose stack or a public network.

## Open items

- Frigate source in the UI, BlindBit checks against a live server, label support in the UI, payment link import.
- CPFP/RBF fee-bump flow, fee estimates in the UI.
- Hardware signing (out of scope for the engine), PSBT export.
- Verify dust/min-relay/full-RBF defaults against the Core version used for testnet4.

## Qualification status (2026-11)

Tested locally and integration-tested in CI on regtest only; not externally qualified; mainnet disabled. As of 2026-11, header validation on main was per-block (no best-chain check) and spend tracking was server-reported, originally targeted in PR #74 and PR #113 (both closed unmerged). Update (2026-12-31): `main` now validates a genesis-anchored header chain with most-work selection in `apps/web/src/features/btc/headers.ts` (wired via `HeaderAnchoredTweakSource` in `scan.ts` and `BtcView.tsx`; not SPV and does not detect an eclipsing server withholding a heavier chain) and tracks confirmed spends locally from scanned blocks' inputs by default in `apps/web/src/features/btc/scan.ts` (`spentStatus`: `'local' | 'provider' | 'unknown'`; mempool spends and gaps stay invisible locally, and per-outpoint provider checks remain opt-in). PayJoin (`packages/btc-payjoin`) is library-only and not wired to the web app; its prevout-lookup finding (audit 17, BITCOIN-01) was re-verified closed. Evidence, defects and the remaining-work estimate are in [QUALIFICATION-2026-11.md](QUALIFICATION-2026-11.md).
