# @ghostpay/settlement-railgun

RAILGUN V2 adapter for `@ghostpay/settlement-provider`. It is **dormant**: the descriptor has `enabledByDefault: false`
and maturity `research`. `authorize` refuses with `PROVIDER_DISABLED` unless an owner approval record is supplied.
Only the local anvil chain (31337, synthetic deployments the caller injects) and a Sepolia **candidate** are known.
The adapter never signs, never broadcasts and never holds an EOA key or RAILGUN spending key. It returns unsigned
transactions for the user's own wallet, or for the upstream broadcaster client the user chose. Mainnet is refused
everywhere.

Status: research code. It has no audit. Privacy statements are limited to what the section "Privacy statements" lists.

## Layout

| Module | Role |
|---|---|
| `port.ts` | `RailgunEnginePort` (wallet SDK), `RailgunBroadcasterPort` (Waku client), `ChainReader` (read-only RPC), `ProofVerifier` (snarkjs). Validators for every port output, which is UNTRUSTED. |
| `deployment.ts` | `RailgunDeployment` pins, `validateDeployment`, `SEPOLIA_CANDIDATE`, `verifyDeployment` (runs before every operation). |
| `artifacts.ts` | Official V2 artifact table (54 shapes: canonical vkey digest, raw vkey SHA-256, zkey and wasm SHA-256), vkey normalisation, the on-chain key comparison. |
| `calldata.ts` | Decoding and static validation of `transact` / `shield` / `approve`. Rebuilds the public signals and recomputes commitments. |
| `verify.ts` | Proof verification through the pinned key, plus chain-state preconditions (root, nullifiers, simulation). |
| `poseidon.ts` | Poseidon through `poseidon-lite` 0.3.0, guarded by known-answer vectors. |
| `address.ts` | 0zk address decoding through `@scure/base` 1.2.6 `bech32m`. |
| `provider.ts` | `createRailgunSettlementProvider`: the `SettlementProvider`, plus `authorize` and `reconcile`. |
| `errors.ts` | `RailgunSettlementError` (a `SettlementError` with a precise `reason`). |
| `scripts/capture-fixtures.mjs` | Captures real SDK output on local anvil through the W1 harness and writes `src/fixtures/anvil-capture.json`. |

`src/recovery/**` belongs to W4 and is re-exported unchanged from `index.ts`.

## Interfaces

```ts
const provider = createRailgunSettlementProvider({
  deployment,            // validateDeployment(...) result: one chain per instance
  policy,                // settlement-provider createNetworkPolicy; assets off 31337 must be owner-approved
  port, reader, verifier, journal,
  seal, open,            // the integration encrypts the journal payload (nullifiers, tx digests)
  approval,              // OwnerApprovalRecord; without it authorize() -> PROVIDER_DISABLED
  broadcaster,           // optional upstream Waku client; without it relayed submission is unsupported
  operations,            // optional subset of deposit | private-transfer | withdrawal
});
await provider.prepareWithdrawal(intent);          // read-only quote: fees, guarantees, steps
const sub = await provider.authorize(intent, { from, acknowledged, signal, onProgress });
// sub.transactions: unsigned; the user's wallet signs and sends them.
await provider.reconcile({ intentDigest: sub.intentDigest, txHash });
```

Each instance serves one deployment, because `SettlementProvider.guarantees(op, mode)` takes no chain id.
`exit-to-origin` is unsupported.

### Capabilities

| Capability | 31337 (synthetic) | Sepolia candidate |
|---|---|---|
| deposit (shield) | supported, self-submission | supported, self-submission |
| private-transfer, withdrawal | supported, self-submission | requires-external-service (`eligibility-service`: a Private POI node); self-submission, plus relayed when a broadcaster client is configured |
| balance-read | supported | supported |
| eligibility-check | supported, always `not-required` (`poiRequired: false`, stated in the deployment) | requires-external-service |
| self-submission | supported. Disclosure: your public address pays gas and is publicly linked to the transaction | same |
| relayed-submission | unsupported (no broadcaster network locally) | requires-external-service (`broadcaster`, `p2p-network`). Upstream Waku broadcaster, not GhostPay. Needs explicit consent. Never a fallback |

### authorize, in order

1. `validateIntent`. The chain must be the deployment chain. `assertActivated` runs before any port or chain call.
2. Quote: asset through `resolveAsset`, amount bounds (uint120), recipient format (0zk for deposit and transfer, 0x
   for withdrawal), then `verifyDeployment`, the gas estimate, and the broadcaster quote when relayed (expiry checked,
   fee capped at `maxBroadcasterFeeBps`, default 100, as in EP-RG-5).
3. `requireOperation` (the consent rule), then engine status (ready, same chain, proxy and POI mode as the pin) and
   the sender's 0zk master public key.
4. Deposit: `guard.acquire`, then `populateShield`, `checkShieldTx`, the gas bound, and the allowance when no
   approval transaction was built. `verifyDeployment` runs again, then the record moves `authorized -> submitted`.
5. Spends: `sync` (abortable), eligibility (`assertEligible`), spendable balance >= amount + broadcaster fee, then
   `guard.acquire`, `proving`, and the port proves with the abort signal and progress. Validation follows:
   `checkProved`, `checkTransact`, the gas bound, `verifyTransactProof`, `verifyDeployment` again (this catches an
   implementation swap during proving), and `verifyTransactChainState`. Only after all of that does the record move
   `proving -> proved -> submitted`. If validation fails the record goes to `failed`; an abort sends it to `abandoned`.
6. The record is written as `submitted` **before** the unsigned transaction is returned. A second `authorize` for
   the same intent fails with `DUPLICATE_AUTHORIZATION`, permanently.

### reconcile

`reconcile({ intentDigest, txHash? })` re-runs `verifyDeployment`, then reads the receipt and the nullifier state.

| Observation | Result |
|---|---|
| Success receipt from the proxy that carries this intent's nullifiers (`Nullified`) or note (`Shield` npk) | `included`, then `confirmed` once the confirmation count is met (default 1 on 31337, 2 elsewhere) |
| Success receipt without this intent's effect | `RECEIPT_INVALID` |
| Reverted receipt with the nullifiers still unspent (or a reverted shield) | `failed`. A retry is safe |
| Reverted receipt, or no receipt, while a nullifier is already spent | `needs-scan`: the record stays `submitted`. Rescan the wallet; never retry blindly |
| No receipt and nothing spent | `pending`. An `included` record falls back to `submitted` (reorg) |

## Checks and their sources

Upstream sources: Railgun-Privacy/contract @36bcf5ed (`contracts/logic/*.sol`); `@railgun-community/engine` 9.9.1
and `wallet` 11.3.5 in the W1 harness.

| Check | Source |
|---|---|
| tx `to` is the pinned proxy, `value` is 0, `chainId` matches | EP-RG-2 (docs/remote/privacy-specs/external-pools.md) |
| Canonical ABI encoding only (re-encode equals input; out-of-range narrow ints refused) | fuzz finding; viem decodes uint120 without a range check |
| One `Transaction` per call; shape `NNxMM` pinned in the deployment | `RailgunSmartWallet.transact` L97; artifact store shapes |
| `boundParams.chainID` equals the chain | `RailgunLogic.validateTransaction` L434 |
| `adaptContract` and `adaptParams` are zero (no relay adapt) | L429 |
| `minGasPrice` is 0 for self-submission or the broadcaster's quoted value | L425; `Globals.sol` L59 |
| Unshield type NONE for a transfer, NORMAL for a withdrawal; REDIRECT refused | L449; `Globals.sol` L54 |
| Ciphertext count: commitments (NONE) or commitments - 1 | L443, L467 |
| Root, nullifiers and commitments < SNARK scalar field; proof coordinates < BN254 base field; no point at infinity | `Verifier.sol` L87; EIP-197 |
| Unshield preimage: npk = recipient address, ERC-20 token = intent asset, subID 0, value = amount, last commitment = `Poseidon(npk, token, value)` | L443-L460, `hashCommitment` L202, `transferTokenOut` L315 |
| Transfer preimage is all zero | L467 (NONE path) |
| Each output note: `Poseidon(Poseidon(mpk, random), token, value)` equals its commitment. Recipient mpk from the 0zk recipient, change from the sender's own address, broadcaster fee note from the quote | engine `note/transact-note.ts`, `utils/poseidon` |
| Public signals `[merkleRoot, keccak256(abi.encode(boundParams)) % r, nullifiers..., commitments...]` | `Verifier.sol` `hashBoundParams` L63, `verify` L87 |
| Artifacts: zkey and wasm SHA-256 equal the pin; vkey canonical digest equals the pin; contract `getVerificationKey(n, m)` equals the vkey (G2 Fp2 swapped) | `Verifier.sol` L50; upstream `formatVKey` |
| Proof: the injected verifier must return exactly `true`; a throw counts as invalid | snarkjs `groth16.verify` |
| `rootHistory[tree][root]`, `nullifiers[tree][n] == false` | L437; `Commitments.sol` |
| Simulation from the submitter, never from `0x...dEaD` | `Verifier.sol` L120, `Globals.sol` L10 |
| Shield: one ERC-20 request, token, value = gross amount, npk = `Poseidon(recipient mpk, random)`; approval is exactly `approve(proxy, amount)` | `RailgunSmartWallet.shield` L21; EP-RG-2 |
| Deployment: chain id, keccak of the proxy code, EIP-1967 implementation slot and its code hash, not paused, `shieldFee`/`unshieldFee` at or below the pin | EIP-1967; upstream `Proxy.sol`; `changeFee` cap L141 |
| Fees: `floor(amount * bps / 10000)` deducted for shield and unshield; no transfer fee | `getFee` L162, L258, L328 |

## Fees (FeeDisclosure)

Each quote lists:

- the protocol fee. `protocol-shield` / `protocol-unshield` are read from chain, exact, and deducted.
  `protocol-transfer` is an exact 0.
- `network-gas`: bounded `0..gasLimit * maxFeePerGas`. A deposit adds 100,000 gas for the approval. When relayed
  the user's public wallet pays no gas, so this is an exact 0.
- `broadcaster` (relayed only): exact quote, paid on top from the private balance.
- `ghostpay-service`: an **exact 0, not applied**, because decision D5 is open.

The populated transactions must fit under the disclosed gas bound, or the adapter refuses with `AMOUNT_MISMATCH`.

## Error codes

Every refusal is a `SettlementError`. `RailgunSettlementError.reason` gives the precise cause:

| reason | code | meaning |
|---|---|---|
| PORT_OUTPUT_INVALID, ADDRESS_INVALID, DEPLOYMENT_INVALID, CALLDATA_INVALID, TARGET_MISMATCH, VKEY_MISMATCH, ARTIFACT_MISMATCH, PROOF_INVALID, COMMITMENT_MISMATCH, RECIPIENT_MISMATCH, ROOT_UNKNOWN, RECEIPT_INVALID | INVALID_INPUT | untrusted data failed a check |
| AMOUNT_MISMATCH | FEE_CONSERVATION | value or gas differs from the intent or disclosure |
| UNSUPPORTED_SHAPE, UNSUPPORTED_ASSET_TYPE | CAPABILITY_UNSUPPORTED | multi-transaction batch, unpinned circuit, non-ERC-20 |
| DEPLOYMENT_NOT_PINNED | PROVIDER_CHAIN_UNSUPPORTED | no single deployment for the chain |
| CHAIN_MISMATCH | CHAIN_NOT_ALLOWED | the RPC or calldata is for another chain |
| DEPLOYMENT_NOT_APPROVED, CODE_HASH_MISMATCH, IMPLEMENTATION_CHANGED, FEE_ABOVE_PIN, ENGINE_MISMATCH | ACTIVATION_REFUSED | what runs on chain or in the engine is not what was pinned |
| CONTRACT_PAUSED, RPC_UNAVAILABLE, WALLET_UNAVAILABLE, SYNC_FAILED, BROADCASTER_UNAVAILABLE, PROOF_GENERATION_FAILED, ABORTED | CAPABILITY_BLOCKED | a dependency is unavailable (settlement-provider has no "unavailable" code) |
| NULLIFIER_SPENT | RECONCILIATION_REQUIRED | an input is already spent |
| INSUFFICIENT_BALANCE, BROADCASTER_FEE_TOO_HIGH | AMOUNT_OUT_OF_BOUNDS | |
| QUOTE_EXPIRED | QUOTE_EXPIRED | broadcaster quote expired |
| POSEIDON_VECTOR_MISMATCH | RUNTIME_UNSUPPORTED | the Poseidon library failed its known-answer vectors |

Messages are fixed text or public data. They never contain amounts, addresses, notes, nullifiers, proofs or keys.

## Privacy statements

`guarantees(op, mode)` follows the upstream design and the phase-1 local evidence. In summary:

- Shields and unshields are public: address, token, amount and time.
- A private transfer keeps amount, token and both 0zk parties off chain.
- Self-submission links the gas-paying public address to the transaction.
- The RPC provider, the POI node (Sepolia), the broadcaster and Waku peers (when relayed) see IP address and timing.
- Amount and timing correlation stays possible.

The adapter makes no privacy statement beyond these.

## Dependencies (owner decision: ADR-0004 exception)

ADR-0004 allows noble and viem only. This package adds two libraries, each already in the root lockfile at the same
version and each already listed in `THIRD_PARTY.md`:

- `poseidon-lite` **0.3.0** (MIT; pool-sdk and pool-circuits use it). Needed to recompute note public keys and
  commitments (Poseidon t3/t4 over BN254). `assertPoseidonVectors()` runs before any provider exists. Its vectors are
  the circomlib t3 and t4 values, an engine npk, an engine note hash, and the on-chain `hashCommitment` of the
  captured unshield (`poseidon.test.ts`).
- `@scure/base` **1.2.6** (MIT; the same version the RAILGUN engine uses). Only `bech32m` decoding of 0zk addresses;
  it is checked against the engine's own encoding of the captured wallets.

No hash, curve or proof code is implemented here. `package-lock.json` changed only in the `packages/settlement-railgun`
dependency entry (two lines). **`THIRD_PARTY.md` must be regenerated** (`node docs/tools/third-party-table.mjs --write`).
Its `--check` was already failing before this change.

## Fixtures

`src/fixtures/anvil-capture.json` is SYNTHETIC: a local anvil run of the real SDK (wallet 11.3.5, engine 9.9.1,
snarkjs 0.7.6) against unmodified upstream contracts. It covers one shield, a transfer of 250,000 and an unshield of
100,000 of a test token. Mnemonics, keys and signatures are never written (the script checks the keys). To
regenerate:

```sh
RG_HARNESS=/path/to/tools/railgun-qualification \
  node packages/settlement-railgun/scripts/capture-fixtures.mjs --work /tmp/rg-capture
```

It needs anvil/forge and the harness `node_modules`, and talks only to the local anvil it starts. If snarkjs is in
the W1 harness, `calldata.test.ts` also runs the real `snarkjs.groth16.verify` against the capture. The other tests
replay the proofs snarkjs verified at capture time.

## Not verified locally

- **Ciphertext recoverability**: the shield and commitment ciphertexts are not decrypted here (that needs viewing
  keys). Whether the recipient can find and spend a note can only be shown by a scan after inclusion. The fuzz test
  documents that changing only the shield ciphertext passes the static checks.
- **Private POI**: `verified` comes from the engine's POI balance buckets (port output). The adapter does not verify
  POI proofs itself. The documented Sepolia aggregator was unreachable in phase 1, and the SDK has no default POI node.
  [UNVERIFIED end to end on Sepolia]
- **Sepolia candidate**: the pins come from a read-only snapshot (block 12347890). The implementation bytecode does
  not match a local build of @36bcf5ed (`NO_MATCH_OR_PARTIAL`). Nothing was ever broadcast to Sepolia. USDC is not
  approved.
- **Broadcaster**: only the port contract and its refusals are tested (fake client). The Waku network was not used.
- **Reverted-receipt identity**: `ChainReader` has no `getTransaction`, so a reverted receipt is trusted to be the
  hash the wallet reported for this intent. Spends are still protected by nullifier state; a deposit could be
  retried twice if the wrong hash is supplied.
- **Multi-transaction batches** (several trees or tokens), relay-adapt flows (native ETH, unshield-to-origin) and
  NFTs are refused, not supported.

## Tests

`npm test -w @ghostpay/settlement-railgun` (vitest with v8 coverage, thresholds 95/90/95/95). Test files:

- `poseidon.test.ts` and `core.test.ts`: library parity, artifacts, deployments, port validators.
- `calldata.test.ts`: decoding, every refusal, proofs, chain state.
- `provider.test.ts`: conformance and negative cases.
- `fuzz.test.ts`: seeded fast-check, 13,000 generated cases.
