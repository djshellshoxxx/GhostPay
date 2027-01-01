# @ghostpay/external-pools-railgun

> **Owner scope 2026-12-30:** the [owner's instruction](../../docs/ai/OWNER_SCOPE_20261230_RAILGUN.md) of that date lifts the deferral of 2026-12-15 for testnet-only, default-off development. This package stays dormant and off by default.
>
> [`@ghostpay/settlement-railgun`](../settlement-railgun/README.md) is the canonical RAILGUN provider. This package keeps three roles: the pinned ABI, the review of a pool route before it is signed, and the emergency exit.

`EP-2`: Railgun adapter for [`@ghostpay/external-pools`](../external-pools/README.md). Entry is `approve(proxy, amount)` + `RailgunSmartWallet.shield` from the stealth address `S1`; exit is an unshield through a broadcaster, or a self-broadcast unshield (operator-free). `private`, `UNLICENSED`, ESM, testnet only.

Status: **proof of concept, not wired into any app, and the SDK glue is not built.** The adapter is written against a `RailgunWalletPort` whose shapes follow the `@railgun-community/wallet` **11.2.0** typings; the package does **not** depend on that SDK (it pulls a large GraphQL-mesh/ethers tree and needs an engine, LevelDB storage, quick-sync, a Waku broadcaster client and PPOI nodes). Everything the port returns is treated as untrusted. What this package can check, it checks; see below and the known limits in [DEVIATIONS.md](DEVIATIONS.md).

## What is verified, and how

| Fact | Source | How |
|---|---|---|
| ABI (`shield`, `transact`, `shieldFee`, `unshieldFee`, `Shield` event) | `Railgun-Privacy/contract` master `36bcf5ed7cf94bfafb6e1a303e1832c769c16780` (2026-08-15), compiled with solc 0.8.28, OZ 4.9.6 outside the repo | [RAN] selectors in `reference/abi-reference.json`, compared by `abi.test.ts` |
| Shield against the real contract code | same commit, deployed on a local anvil | [RAN] `anvil.integration.test.ts`: fee read from the contract, SDK-output check accepts a real-shaped call, the contract executes it, `recordEntry` reads the net value from the real `Shield` log (treasury received the fee) |
| Fee semantics: inclusive, `credited = value - floor(value * bps / 10000)`; `Shield.commitments[i].value` is the net value; unshield recipient is `address(uint160(npk))` | `RailgunLogic.getFee/transferTokenIn/transferTokenOut` | [P] source + [RAN] shield on anvil; unshield decoding tested with fixtures only |
| Sepolia proxy `0xeCFC...3fea`, relay adapt `0x7e3d...214D`, WETH `0xfFf9...6B14`, deployment block 5784866 | `Railgun-Community/shared-models` `network-config.ts` | [P] copied; EIP-55 checksum validated by the manifest parser. **Liveness not checked by this package.** The settlement adapter has its own pin of the proxy, with code hashes (`packages/settlement-railgun/src/deployment.ts`). |
| Base Sepolia is not a Railgun network in shared-models (`NetworkName` of 8.2.3 has Ethereum, BNB Chain, Polygon, Arbitrum, Base, Sepolia, Amoy, Hardhat) | same file; [RESEARCH.md](../../docs/qualification/gp-railgun-01/RESEARCH.md) section 3 | [P] |
| `@railgun-community/wallet` was at **11.2.0** when the port was written (spec said 10.9.0; the newest version on 2026-12-30 is 11.3.5, which the port was not compared with); engine `^9.8.0`, shared-models `^8.2.0`; MIT; `postinstall.js` only patches `cipher-base` for React Native projects and is a no-op otherwise | `npm pack` of the tarball, read without running scripts | [P] |
| Shield key message `RAILGUN_SHIELD` | `@railgun-community/engine` 9.9.1 `ShieldNote.getShieldPrivateKeySignatureMessage()`, used by `wallet` 11.3.5 (the versions of `tools/railgun-qualification`) | [RAN] the installed function was called once and gave this text; the constant in `adapter.ts` is compared in `ep-review.test.ts` |
| SDK function names `startRailgunEngine`, `createRailgunWallet`, `getShieldPrivateKeySignatureMessage`, `populateShield`, `generateUnshieldProof`, `populateProvedUnshield` | 11.2.0 `.d.ts` | [P] |

## What is checked at run time (the point of the adapter)

- **EP-RG-2** The shield transaction the SDK returns must target the pinned proxy, carry no value, decode as `shield(...)` with exactly one ERC-20 request for the requested token and amount and an in-range `npk`; the approval is exactly the amount to the same proxy. Calldata must be canonically encoded, and the bytes that were checked are the bytes handed out.
- The one-time address signs one fixed text for the shield key, `RAILGUN_SHIELD`. If the SDK returns anything else, the signer is not asked.
- **EP-GEN-4** `prepareEntry` reads the code hash and the shield fee again. A fee that differs from the quote is refused.
- **EP-RG-4** `shieldFee()` / `unshieldFee()` are read from the proxy and capped (default 100 bps); the emergency exit ignores the cap so a governance fee change cannot trap funds.
- **EP-RG-5** Broadcaster fee must be in the note's token and within `maxBroadcasterFeeBps` (default 100) and the user's limit; the unshield calldata is decoded: exactly one transaction with one plain unshield (`NORMAL`, never `REDIRECT`), no relay adapt target, bound to the chain, token = note token, destination = the chosen address, value within the note, amounts equal to the quote. It must spend one coin and make no change; if the wallet picked other coins than the exact one, the exit is refused and the note stays usable (DEVIATIONS item 18).
- **EP-RG-6** Self-broadcast needs the N3 acknowledgement and builds the unshield for a gas-funded address. It needs a `confirmed` note that no broadcaster has, and a quote with an expiry at most 10 minutes ahead. Call `Vault.startSelfExit` before the wallet is asked, and `Vault.cancelSelfExit` if the user refuses there. After a revert or an unknown outcome, send the same transaction again; do not prepare a new one. `prepareEmergencyExit` has no such limits and needs no broadcaster, PPOI call or fetch.
- **EP-RG-7** `ppoiStatus` from the port is carried in the quote and read again before the proof and before the hand-over. Only `valid` is submitted to a broadcaster; `pending`, `blocked`, `unsupported`, missing and unknown values are refused. A self-broadcast quote shows the status, or `unknown` when no list provider answers within 5 s.
- `executeExit` returns `newState: 'exiting'` once the transaction may have left the device. A broadcaster hash is not a receipt, and `txHash: null` means that the outcome is unknown. The note becomes `exited` when a rescan sees the spend with enough confirmations, or when the app has checked the receipt.
- A mined shield with a valid receipt is recorded as `pending` when the wallet cannot confirm ownership within 10 s. A later rescan moves it to `confirmed`, and also finds a shield that was never recorded.
- Text of SDK and RPC errors is replaced by a fixed message, because it can quote keys or endpoints.

Only ERC-20 tokens are supported (native coin would need a wrap step: not implemented).

## Two ports for RAILGUN

| | `RailgunWalletPort` (this package) | `RailgunEnginePort` ([`settlement-railgun`](../settlement-railgun/README.md)) |
|---|---|---|
| Purpose | Route review and emergency exit for funds that are already in a pool (GP-CS-01) | Settlement flow: deposit, private transfer, withdrawal |
| Secrets | `openWallet(entropy)` and `populateShield({ shieldPrivateKey })` pass through the caller | No seed and no private key crosses the port. Recovery words use separate wallet calls of the runtime client |
| State | Own encrypted note vault, `scanShields`, `ownsShield` | Engine store of the runtime, and the encrypted intent journal |
| Submission | `quoteBroadcasterFee` and `broadcast` | Returns unsigned transactions. The user's wallet signs and sends |
| Guard against paying twice | Consent and exit records of the vault | `SettlementGuard` and the content key |
| Who implements it | Only test fakes | The client of the isolated runtime (`packages/settlement-railgun/src/runtime/client.ts`) and the harness (`tools/railgun-qualification`), both for the local chain 31337 only |

There is no bridge between the two, on purpose:

- A bridge from `RailgunEnginePort` would need a seed and a shield key on the app side. That breaks the boundary of the
  runtime.
- It would need `broadcast`. The settlement flow has no broadcaster.
- Two guards could spend from one wallet without seeing each other.
- `RailgunWalletPort` has no real implementation, so a bridge would have no caller.

They share three names, in one direction: settlement-railgun takes `railgunAbi`, `erc20Abi` and `SNARK_SCALAR_FIELD` from
external-pools-railgun. The external-pools packages import nothing from the settlement packages. Both rules are tested in
[`boundary.test.ts`](../settlement-railgun/src/boundary.test.ts). If the emergency exit gets a real adapter, it has to be
a new set of operations in the runtime, behind a new protocol version, and not a second host for the SDK.

## Tests

2026-12-30, `npm test` with `RG_CONTRACTS_OUT` and `REQUIRE_ANVIL=1`: 86 tests pass, including the anvil test; it is skipped without them. Coverage thresholds 95/90/95/95 are unchanged.

```bash
export PATH=/home/user/tools:$PATH
RG_CONTRACTS_OUT=<forge out dir of Railgun-Privacy/contract 36bcf5e + a tiny TestToken> REQUIRE_ANVIL=1 npm test
```

## Not verified

See [DEVIATIONS.md](DEVIATIONS.md): any live Railgun testnet interaction, the SDK glue, PPOI, broadcasters, the shield-key derivation convention, Sepolia code hashes.
