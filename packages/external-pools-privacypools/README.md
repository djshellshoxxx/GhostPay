# @ghostpay/external-pools-privacypools

`EP-1`: 0xbow Privacy Pools **V1** adapter for [`@ghostpay/external-pools`](../external-pools/README.md). `private`, `UNLICENSED`, ESM, **testnet only, experimental and unaudited**. It is not the Privacy Pools v2 integration.

Scope: the [owner instruction of 2026-12-30](../../docs/ai/OWNER_SCOPE_20261230_PPV1.md) asks for this V1 integration, disabled by default and outside the lean beta release. Decisions: [design](../../docs/qualification/privacy-pools-v1/DESIGN.md). The only app wiring is the web app's opt-in local Privacy Pools build (`npm run build:privacy-pools -w @ghostpay/web`); the default and lean builds do not include it.

## What it does

- Entry is a plain `Entrypoint.deposit` from the stealth address `S1`.
- Exit is a relayed withdrawal (or a self-relay) with a **locally verified Groth16 proof**.
- The operator-free exit is `ragequit` from `S1`. It needs no ASP, relayer or withdraw circuit.
- ETH and Circle USDC on Ethereum Sepolia. No Base Sepolia deployment was found; the USDT pool is not offered.

The Sepolia contracts, the ASP and the relayers are **third parties**. The manifest pins the contract addresses, code hashes and Entrypoint implementation.

## Entry points

| Import | Contents |
|---|---|
| `@ghostpay/external-pools-privacypools` | `PrivacyPoolsSession` (what a UI calls), `restoreBackup`, `TxNotSentError`, `PrivacyPoolsAdapter`, `OxbowAsp`, `createViemPpChainReader`, `RelayerClient`, errors, ABI, Merkle and state helpers, types |
| `@ghostpay/external-pools-privacypools/sdk-crypto` | `createSdkCrypto(artifacts)`: the SDK-backed `PrivacyPoolsCrypto`. The SDK is loaded by dynamic `import()` and its bundle contains GPL-3.0 code |

Everything external is injected: `PpChainReader`, `ExitTransport` (the only `fetch`), `PrivacyPoolsCrypto`, `AspSource` and optionally `PpStateSource` and `PpDepositHistory` (`OxbowAsp` implements the last three).

```ts
const chain = createViemPpChainReader(() => publicClient);
const asp = new OxbowAsp({ manifest: TESTNET_MANIFEST, chain, transport });
const adapter = new PrivacyPoolsAdapter({ manifest: TESTNET_MANIFEST, chain, transport, crypto, asp, stateSource: asp, history: asp });
```

## Session facade (what a UI calls)

`PrivacyPoolsSession` puts an unlocked `Vault` from `@ghostpay/external-pools` around the adapter. It never holds a signing key.

```ts
const session = new PrivacyPoolsSession({ manifest: TESTNET_MANIFEST, chain, transport, crypto, asp, stateSource: asp, history: asp, vault });
await session.reconcile();                                   // on every load; sends nothing

const file = await session.exportBackup(passphrase);         // save it, read it back, then:
await session.verifyBackup(savedFile, passphrase);           // deposits stay disabled until this passes

const plan = await session.prepareDeposit({ chainId, asset: 'native', amount, depositor: s1 });
// show plan.txs (exactly what will be signed) and plan.warnings
const note = await session.deposit(plan, send, { signerRef, acknowledged: true });

const quote = await session.quoteExit(note.noteId, { destination });
await session.exit(note.noteId, quote);                      // or, without ASP or relayer:
const tx = await session.prepareRagequit(note.noteId);
await session.ragequit(note.noteId, tx, send);
```

`send: TxSender = (tx, onBroadcast) => Promise<receipt>` signs and sends `tx` unchanged. It calls `onBroadcast(hash)` as soon as the hash is known; a sender that calls it before broadcasting must not broadcast when it rejects, as it does once the vault is locked. It throws `TxNotSentError` only when nothing was broadcast; any other error is treated as an unknown outcome.

| Method | Result |
|---|---|
| `backupVerified`, `exportBackup`, `verifyBackup` | Backup gate. `restoreBackup(storage, file, passphrase)` fills an **empty** store or nothing |
| `notes`, `pendingDeposits`, `depositReview` | Notes with their unresolved attempts; deposits that have no note yet |
| `prepareDeposit`, `deposit` | Plans are frozen, single use and tied to the session |
| `quoteExit`, `exit` | Relayed exit. `exit(noteId, quote, assertCurrent?)` calls `assertCurrent` right before the request leaves; if it throws, nothing is posted. Self-relay is on the adapter only |
| `prepareRagequit`, `ragequit` | Only the transaction this session prepared is sent |
| `reconcile` | `{ updated, unresolved, errors }` from chain evidence |
| `abandon(id)` | Gives up on an unresolved attempt. It does not cancel a broadcast transaction |
| `recover(chainId, { stealthAddresses? })` | `{ notes, unverified, failures, complete }` |

Rules it keeps:

- The root seed is 32 bytes from `crypto.getRandomValues`, stored only encrypted in the vault.
- Every deposit, exit and ragequit is written to the encrypted vault **before** anything is sent. An unresolved attempt blocks a second one (ragequit stays possible while a relayed exit is unanswered). Nothing is resent automatically.
- Once the vault is locked, the session asks for no further signature, lets nothing be broadcast by a sender that waits for `onBroadcast`, and posts no withdrawal, also when the lock came while the proof was being made. A relayed exit is marked as not yet sent until its request leaves, and `reconcile` closes one that never left.
- A deposit value that one address may already have published (abandoned or reverted after it was handed to the sender) is never signed by another address. The same address can use it again. If recovery could no longer reach the next free index, the deposit is refused (`PRECOMMITMENT_EXHAUSTED`).
- A note moves forward only, and only on chain evidence: `confirmed` when its commitment is in the pool's tree; `exited` or `ragequit` when the chain shows which. `exiting` is not written to the vault: it is a note with an open attempt.
- The backup file is one encrypted bundle of the vault's encrypted records (several pieces for a very large vault): without the password it shows its size and scrypt cost, not the record names, which are hashes of depositing addresses and note ids. It counts after it was restored into memory and compared.
- An incomplete `recover` marks the chain's scope `incomplete`, which blocks new deposits until a later one succeeds.

## Fail-closed rules

| Situation | Behaviour |
|---|---|
| Unverified manifest, code hash or EIP-1967 implementation differs | No deposit and no relayed or self-relayed exit (`MANIFEST_MISMATCH`, `CODE_HASH_MISMATCH`). Ragequit is not affected |
| ASP set whose root is not `Entrypoint.latestRoot()` | `ASP_UNAVAILABLE` |
| State leaves whose root is not one of the pool's last 64 | Indexer list ignored, logs scanned; still unknown is `STATE_UNAVAILABLE` |
| Relay fee above 100 bps | `RelayFeeAboveCapError`, unless the caller passes a higher `maxFeeBps` |
| Quote expired while proving | A new quote; the proof is reused only if the withdrawal data is byte-identical |
| `/relayer/request` sent and no clear refusal | `RelayOutcomeUnknownError`. **Never retried**; `reconcile` reads the chain |
| Relayer HTTP refusal | `RelayerHttpError` with `relayerCode` and `suggestedMinAmount` |
| Relayer claims success | `exited` only if the nullifier is spent on chain, else `exiting` |
| Artifact digest differs | No proof (`ARTIFACT_HASH_MISMATCH`) |

`noteState(note)` returns `pending`, `confirmed`, `exited` or `ragequit` from the chain; `noteEvidence(note)` returns `{ spent, inStateTree }`. `depositReview(note)` returns `approved`, `pending`, `declined`, `poi_required` or `not-listed`, filtered locally from the whole deposit list. It is the ASP's word, for display only.

## Recovery

`PrivacyPoolsSession.recover` first reads **no log or receipt**: it derives each deposit index from the seed, looks its precommitment up in the ASP's whole deposit list, finds the note's label as `keccak256(scope, nonce)` against the verified state leaves and reads depositor and spent state from the contracts. Anything it cannot verify is counted, never guessed. With `stealthAddresses` it then falls back to the adapter's `recover` for what is missing. A deposit index the chain says is used, but whose deposit neither path can turn into a note (for example one paid by an address that was not passed in), is counted as `unverified` and the result is not `complete`.

The adapter's `recover` rebuilds notes from the root seed. With `history`, the ASP's deposit list only locates transactions: each deposit is taken from the pinned pool's receipt log, and its state from the chain. A deposit the list lacks is searched for in the logs, newest first. Without `history`, or if it fails, logs are scanned from the start block. Pass a third argument to be told of each used precommitment it could not rebuild; without it the generator only yields what it found.

The adapter's `recover` needs an RPC that serves old transaction receipts. `ethereum-sepolia-rpc.publicnode.com` pruned them when checked on 2026-12-30; `sepolia.drpc.org` returned one, but rate limits.

## Who learns what

- The ASP and relayer see the caller's network address. The ASP is asked only for whole lists and the pool scope, never for one deposit.
- The RPC provider sees every read. `noteEvidence`, `reconcile`, recovery and the exit confirmation ask about a note's nullifier hash, so the provider **can link that deposit to its exit**. Use your own node to avoid this.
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

The anvil test deploys the upstream contracts, deposits, relays a real proof through an in-test relayer stand-in, ragequits an unapproved deposit, self-relays, recovers the states from logs and again without any log, and drives a session through an interrupted deposit, `reconcile` and ragequit.

On 2026-12-30 the adapter and `OxbowAsp` were also run **read-only** against Sepolia (code hashes, implementation pin, ASP and state roots, deposit lists, relayer details). No public transaction was sent and nothing was posted to `/relayer/request`.

## Sources

| Fact | Source |
|---|---|
| Contract ABI subset and `RelayData` | `0xbow-io/privacy-pools-core` `packages/contracts/src`; `reference/abi-reference.json`, `abi.test.ts` |
| Sepolia bytecode equals a build of `6f82c0b` | Research for the design, 2026-12-30 |
| Circuit SHA-256 digests | SDK README table, compared with the six upstream files |
| `merkle.test.ts` root vectors | `leaves_and_roots.csv` upstream (Apache-2.0) |

Open points: [DEVIATIONS.md](DEVIATIONS.md).
