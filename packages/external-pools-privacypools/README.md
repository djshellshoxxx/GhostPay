# @ghostpay/external-pools-privacypools

`EP-1`: 0xbow Privacy Pools **V1** adapter for [`@ghostpay/external-pools`](../external-pools/README.md). `private`, `UNLICENSED`, ESM, **testnet only, experimental and unaudited**. It is not the Privacy Pools v2 integration.

Scope: the [owner instruction of 2026-12-30](../../docs/ai/OWNER_SCOPE_20261230_PPV1.md) asks for this V1 integration, disabled by default and outside the lean beta release. Decisions: [design](../../docs/qualification/privacy-pools-v1/DESIGN.md). This package on its own is not wired into any app.

## What it does

- Entry is a plain `Entrypoint.deposit` from the stealth address `S1`.
- Exit is a relayed withdrawal (or a self-relay) with a **locally verified Groth16 proof**.
- The operator-free exit is `ragequit` from `S1`. It needs no ASP, relayer or withdraw circuit.
- ETH and Circle USDC on Ethereum Sepolia. No Base Sepolia deployment was found; the USDT pool is not offered.

The Sepolia contracts, the ASP and the relayers are **third parties**. The manifest pins the contract addresses, code hashes and Entrypoint implementation.

## Entry points

| Import | Contents |
|---|---|
| `@ghostpay/external-pools-privacypools` | `PrivacyPoolsAdapter`, `OxbowAsp`, `createViemPpChainReader`, `RelayerClient`, errors, ABI, Merkle and state helpers, types |
| `@ghostpay/external-pools-privacypools/sdk-crypto` | `createSdkCrypto(artifacts)`: the SDK-backed `PrivacyPoolsCrypto`. The SDK is loaded by dynamic `import()` and its bundle contains GPL-3.0 code |

Everything external is injected: `PpChainReader`, `ExitTransport` (the only `fetch`), `PrivacyPoolsCrypto`, `AspSource` and optionally `PpStateSource` and `PpDepositHistory` (`OxbowAsp` implements the last three).

```ts
const chain = createViemPpChainReader(() => publicClient);
const asp = new OxbowAsp({ manifest: TESTNET_MANIFEST, chain, transport });
const adapter = new PrivacyPoolsAdapter({ manifest: TESTNET_MANIFEST, chain, transport, crypto, asp, stateSource: asp, history: asp });
```

## Fail-closed rules

| Situation | Behaviour |
|---|---|
| Unverified manifest, code hash or EIP-1967 implementation differs | No deposit and no relayed or self-relayed exit (`MANIFEST_MISMATCH`, `CODE_HASH_MISMATCH`). Ragequit is not affected |
| ASP set whose root is not `Entrypoint.latestRoot()` | `ASP_UNAVAILABLE` |
| State leaves whose root is not one of the pool's last 64 | Indexer list ignored, logs scanned; still unknown is `STATE_UNAVAILABLE` |
| Relay fee above 100 bps | `RelayFeeAboveCapError`, unless the caller passes a higher `maxFeeBps` |
| Quote expired while proving | A new quote; the proof is reused only if the withdrawal data is byte-identical |
| `/relayer/request` sent and no clear refusal | `RelayOutcomeUnknownError`. **Never retried**; reconcile with `noteEvidence` |
| Relayer HTTP refusal | `RelayerHttpError` with `relayerCode` and `suggestedMinAmount` |
| Relayer claims success | `exited` only if the nullifier is spent on chain, else `exiting` |
| Artifact digest differs | No proof (`ARTIFACT_HASH_MISMATCH`) |

`noteEvidence(note)` returns `{ spent, inStateTree }`. `depositReview(note)` returns `approved`, `pending`, `declined`, `poi_required` or `not-listed`, filtered locally from the whole deposit list. It is the ASP's word, for display only.

## Recovery

`recover` rebuilds notes from the root seed. With `history`, the ASP's deposit list only locates transactions: each deposit is taken from the pinned pool's receipt log, and its state from the chain. A deposit the list lacks is searched for in the logs, newest first. Without `history`, or if it fails, logs are scanned from the start block.

Recovery needs an RPC that serves old transaction receipts. `ethereum-sepolia-rpc.publicnode.com` pruned them when checked on 2026-12-30; `sepolia.drpc.org` returned one, but rate limits.

## Who learns what

- The ASP and relayer see the caller's network address. The ASP is asked only for whole lists and the pool scope, never for one deposit.
- The RPC provider sees every read. `noteEvidence`, recovery and the exit confirmation ask about a note's nullifier hash, so the provider **can link that deposit to its exit**. Use your own node to avoid this.
- The ragequit and every deposit are public and tied to `S1`.

## Tests

```bash
npm test                      # unit and fuzz tests; thresholds 95/90/95/95
```

Real circuits and contracts (skipped without these):

```bash
node ../../scripts/integration/prepare-external-fixtures.mjs   # prints PP_CONTRACTS_OUT and PP_ARTIFACT_DIR
PP_CONTRACTS_OUT=... PP_ARTIFACT_DIR=... ANVIL_BIN=... REQUIRE_ANVIL=1 npm test
```

The anvil test deploys the upstream contracts, deposits, relays a real proof through an in-test relayer stand-in, ragequits an unapproved deposit, self-relays and recovers the states.

On 2026-12-30 the adapter and `OxbowAsp` were also run **read-only** against Sepolia (code hashes, implementation pin, ASP and state roots, deposit lists, relayer details). No public transaction was sent and nothing was posted to `/relayer/request`.

## Sources

| Fact | Source |
|---|---|
| Contract ABI subset and `RelayData` | `0xbow-io/privacy-pools-core` `packages/contracts/src`; `reference/abi-reference.json`, `abi.test.ts` |
| Sepolia bytecode equals a build of `6f82c0b` | Research for the design, 2026-12-30 |
| Circuit SHA-256 digests | SDK README table, compared with the six upstream files |
| `merkle.test.ts` root vectors | `leaves_and_roots.csv` upstream (Apache-2.0) |

Open points: [DEVIATIONS.md](DEVIATIONS.md).
