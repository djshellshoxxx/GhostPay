# @ghostpay/settlement-railgun

RAILGUN V2 adapter for `@ghostpay/settlement-provider`. It is **dormant**: the descriptor has `enabledByDefault: false`
and maturity `research`. `authorize` refuses with `PROVIDER_DISABLED` unless an owner approval record is supplied.
Only the local anvil chain (31337, synthetic deployments the caller injects) and a Sepolia **candidate** are known.
The adapter never signs, never broadcasts and never holds an EOA key or RAILGUN spending key. It returns unsigned
transactions for the user's own wallet, or for the upstream broadcaster client the user chose. Mainnet is refused
everywhere.

Status: research code. It has no audit. Privacy statements are limited to what the section "Privacy statements" lists.
R1 (W6 remediation, provider version 0.2.0) changed the public API; see "R1 breaking changes" below.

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
| `provider.ts` | `createRailgunSettlementProvider` (async): the `SettlementProvider`, plus `authorize`, `reconcile` and `abandon`. |
| `disclosures.ts` | Disclosure texts and `guaranteeFor` (exported as `RAILGUN_DISCLOSURE_TEXT`, `railgunGuarantees`). |
| `verifier-kat.ts` | `assertVerifierKnownAnswers`: known-answer test of the injected Groth16 verifier (captured 01x02 proof). |
| `errors.ts` | `RailgunSettlementError` (a `SettlementError` with a precise `reason`). |
| `scripts/capture-fixtures.mjs` | Captures real SDK output on local anvil through the W1 harness and writes `src/fixtures/anvil-capture.json`. |

`src/recovery/**` belongs to W4 and is re-exported unchanged from `index.ts`. The provider calls its
`assertRailgunSpendSafeguards` before every spend (R1, RG-REC-02) and exports the inputs it needs through
`recoveryBindings()` (R1 integration).

## Interfaces

```ts
const provider = await createRailgunSettlementProvider({
  deployment,            // RailgunDeployment; re-validated by the factory (one chain per instance)
  policy,                // settlement-provider createNetworkPolicy; assets off 31337 must be owner-approved
  port, reader, journal,
  verifier,              // trusted Groth16 verifier; the factory runs a known-answer test on it
  seal, open,            // (bytes, { intentDigest, version, state }) -> bytes; `open` must refuse another context
  expectedWallet,        // the 127-char 0zk address (or its recovery fingerprint) this instance may spend from
  contentKeySecret,      // 16..256 bytes known only to this wallet: keys the duplicate-payment guard
  recoveryState,         // () => Promise<RailgunRecoveryState>; required when a spend is offered (spend gate)
  approval,              // OwnerApprovalRecord bound to provider.deploymentDigest; without it authorize() -> PROVIDER_DISABLED
  approvalVerifier,      // authenticates the approval; required off 31337
  broadcaster,           // optional upstream Waku client; without it relayed submission is unsupported
  operations,            // optional subset of deposit | private-transfer | withdrawal
  timeouts,              // optional watchdog per port call kind (call 30 s, sync 15 min, prove 10 min, verify 2 min)
});
const reviewed = await provider.prepareWithdrawal(intent);   // read-only quote the user reviews
const sub = await provider.authorize(intent, { from, acknowledged, reviewed, signal, onProgress });
// sub.transactions: unsigned; the user's wallet signs and sends them.
await provider.reconcile({ intentDigest: sub.intentDigest, txHash });
await provider.abandon({ intentDigest, txHashes, userAcknowledged: true }); // only with chain evidence, see below
// R2 (REG-08): when reconcile says `acknowledgedAbandonable`, the user may abandon without a finished search:
await provider.abandon({ intentDigest, userAcknowledged: true, acknowledgeIncompleteSearch: true });
await provider.release({ intentDigest, userAcknowledged: true }); // R2 (REG-09): allow the same payment again
// R2 (REG-4): pass the inventory stored last time; store bindings.nextInventory (recovery nextInventoryFrom).
const bindings = await provider.recoveryBindings({ previous, lastFullScan }); // live journal view, intents, nextInventory
await store(await encodeInventory(bindings.nextInventory!)); // non-null when previous is given; then decode before use
await applyReconciliation(provider.journalGuard(), record, reconciliation); // R2 (REG-04): re-seals each step
await provider.repairJournalPayload({ intentDigest, userAcknowledged: true }); // R2 (REG-04): repair an old record
```

Each instance serves one deployment. `guarantees(op, mode, chainId?)` refuses any other chain.
`exit-to-origin` is unsupported.

### R1 breaking changes (dormant package)

- `createRailgunSettlementProvider` is async. New required options: `expectedWallet`, `contentKeySecret`,
  `recoveryState` (when a spend is offered). `seal`/`open` receive a `SealContext`. The `minConfirmations` option is
  gone: `RailgunDeployment.minConfirmations` (and `poiListKeys`) replace it.
- `authorize` needs `ctx.reviewed` (the prepared operation the user saw). The provider exposes `deploymentDigest`
  and `abandon`.
- `ChainReader` adds `estimateGas`, `getTransaction` and `getLogs`. `RailgunEnginePort` adds optional `poiLists`
  (required for spends off 31337).
- `ReconcileResult` adds `evidence`, `abandonable` and `feeCheck`; statuses add `fee-discrepancy` and `abandoned`.
- Error codes: unavailable dependencies are `DEPENDENCY_UNAVAILABLE`; withdrawal recipients `RECIPIENT_INVALID`;
  see "Error codes". `DEPLOYMENT_NOT_APPROVED` is removed (settlement-provider `assertBoundActivation` decides).
- `RAILGUN_PROVIDER_VERSION` is `0.2.0`; owner approvals name it.

### R1 integration changes (wiring to `src/recovery`)

- `RailgunRecoveryState.backupConfirmation` is a branded `VerifiedBackupConfirmation` (from `confirmRailgunBackup`, a
  restore report or `decodeBackupConfirmation`); a look-alike object is `BACKUP_UNCONFIRMED`. `local` must carry
  `walletFingerprint` and `scannedFromBlock` (recovery R1). The provider passes the recovery gate a validated view of
  **every** journal record (released included) and the record count, so a stale inventory blocks spends.
- `provider.recoveryBindings()` returns `RailgunRecoveryBindings`: `journal` (`JournalView[]`), `journalRecordCount`,
  `intents` (`InventoryIntent[]` of every non-final record, with the recorded `txKeccak`, deposit `npk`, spend
  nullifiers and, once reconciled, `txHash` and `includedBlock`), `railgunProxies` and `minConfirmations` for
  `restoreRailgunWallet`, and `ownActivity` (first and last included block) for the inventory chain record. The
  integration re-exports the inventory after every journal write: since R2 it stores `nextInventory` from
  `recoveryBindings({ previous })` (R2 integration, below), never an inventory built from the bindings alone.
- The sealed journal payload has optional `txHash` and `includedBlock` (written when a bound receipt is reconciled).
  Older payloads still open.
- `abandon` accepts a spend whose bound transaction reverted at depth with its nullifiers unspent and records
  settlement-provider `RevertedReplayableAbandonEvidence`; `reconcile` reports such a record `abandonable`.
- Every guarantee carries `atRest` (`local-device`): what the engine stores in plaintext on the device (`atRestFor`).

### R2 changes (W6 pass-2 remediation)

Additive unless marked breaking. Tests: `src/remediation-r2.test.ts` (named by finding id).

- **Inputs read once (REG-01, FV2-01, W6-12, REG-07).** `authorize` reads the caller's intent and context once; the
  review check, the journal digest and the transaction use that one copy. The factory snapshots its options once
  (`port`, `reader`, `journal`, `seal`/`open`, `verifier`, `approval`, `approvalVerifier`, `policy`, `recoveryState`,
  ...): changing the options object later has no effect, and the verifier the known-answer test ran on is the one
  spends use. To revoke an approval, build a new instance.
- **Journal payloads re-sealed (REG-04, REG-04b).** Every provider write re-seals the payload for the new record's
  `(intentDigest, version, state)`. `provider.journalGuard()` is a guard for `applyReconciliation` that re-seals each
  step; a plain `SettlementGuard` passes the old bytes on and leaves the record unreadable (fail closed:
  `INVALID_INPUT: journal payload unreadable`). `provider.repairJournalPayload({ intentDigest, userAcknowledged: true })`
  re-seals a record whose payload still opens for an earlier version of the same intent (at most 8 back); a payload of
  another intent never opens (RG-INFO-01), and a submitted record never takes a pre-submission stub. Otherwise
  `INVALID_INPUT: journal payload unrecoverable`: restore the wallet from its recovery inventory.
- **Release (REG-09).** `provider.release({ intentDigest, userAcknowledged: true })` releases a final record (confirmed,
  failed, abandoned before submission), so the same payment can be authorized again. A record that may be on chain or
  is watched is `RECONCILIATION_REQUIRED`.
- **Canonical content key (REG-02, breaking for stored keys).** The duplicate and retry guards key on
  `railgunContentIntent(intent)`: recipient `railgun-mpk:<master public key>` (0zk) or the lowercase address
  (withdrawal), submission fixed to `self-submission`. The same payee encoded for another network, or relayed instead
  of self-submitted, is the same payment. Keys of records written by 0.2.0 before R2 differ.
- **Exits for watched spends (REG-03).** A watched spend whose notes another payment spent moves to `failed`
  (`nullifier-spent`) on evidence: another confirmed record of this journal spent one of its nullifiers in the same
  tree with other calldata, or a final successful proxy transaction spent one of them without carrying its output
  commitments (found from the `Nullified` logs, or named by hash). `watchedRetries` skips such records, so a new
  payment is no longer refused with `NULLIFIER_SPENT`. Spend payloads record their output `commitments`.
- **Recorded hash (REG-05).** A hashless `reconcile` re-reads the bound hash an earlier reconcile recorded.
- **Bound shields only (REG-06).** A hashless deposit search counts only a Shield transaction bound to the intent;
  third-party shields to the same note public key are skipped (at most 32 candidates, then `log-range-too-large`).
- **Acknowledged incomplete search (REG-08, REG-08b).** Log reads split a dense or refused range in halves (at most 64
  requests) and stop with "unavailable" instead of throwing. When the search cannot finish (beyond 100,000 blocks, too
  dense), `reconcile` returns `log-range-too-large` with `acknowledgedAbandonable: true` once the submission is deep;
  `abandon({ ..., acknowledgeIncompleteSearch: true })` then records `searchIncomplete: true` evidence. The record
  stays watched: a later reconcile with the hash still records late inclusion.
- **Reorged inclusion (FV2-03).** An `included` spend whose bound receipt re-reads reverted at depth steps back to
  `submitted` (`includedBlock` dropped) and is abandonable as `reverted-replayable`.
- **Inventory carry-forward (REG-4).** `recoveryBindings({ previous })` takes the last verified inventory (of this
  wallet) and returns `nextInventory`, which keeps its not-final intents that this journal lost or holds in an earlier
  state (`carriedForward`), never lowers the record count while lost, and keeps `journalCoverage` `lost` once set.
  Deposits are refused (`INVENTORY_INCOMPLETE`) while `recoveryState`'s inventory lists an intent the journal does not
  hold, or the journal is behind it. Since the R2 integration the builder is the recovery module's
  `nextInventoryFrom` (below).

### R2 integration (adapter + recovery, int-r2)

Tests: `src/integration-r2.test.ts` (named `R2-INT <finding id>`).

- **One builder for the next inventory (REG-4).** `recoveryBindings()` always describes the live journal only:
  `chainId` (new), `journal`, `journalRecordCount` (`journal.length`), `intents`, `ownActivity`. That makes the
  bindings a recovery `InventoryUpdate` as they are, for `nextInventoryFrom(previous, bindings)` and
  `acceptJournalLoss({ update: bindings })`. With `previous` (and optionally `lastFullScan`, the integration's last
  full scan of the deployment chain) the bindings also carry `nextInventory = nextInventoryFrom(previous, { ...bindings,
  lastFullScan })`, and `journalCoverage` / `carriedForward` are taken from it. So the adapter inherits the recovery
  rules: a journal that went backwards (a record before submission, or final without a submission, that the previous
  inventory saw submitted) is `lost` and keeps the submitted copy; a shorter journal stays `lost` when the bindings
  are fed to the builder; `journalLossAcceptedAt` is carried. Breaking against AB2's pre-integration R2 shape:
  `intents` and `journalRecordCount` with `previous` no longer include carried intents (they are in `nextInventory`).
  `lastFullScan` without `previous` is `INVALID_INPUT`; a `previous` that does not list the deployment chain is
  `INVALID_INPUT` (from `nextInventoryFrom`).
- **Refusals name their cause (REG-2, REG-5).** Spend gate refusals pass through unchanged with the recovery
  `detail` (`RailgunRecoveryError.detail`, `RECOVERY_DETAILS`). The deposit gate's `INVENTORY_INCOMPLETE` now
  carries `journal-lost` (the inventory recorded the loss) or `journal-behind` (the journal lost records or intents
  the inventory lists).
- **Leaving a lost journal (REG-2).** The only exit is the recovery module's acknowledged one: re-export
  (`nextInventory`, now `lost`), `restoreRailgunWallet` with `bindings.journal`, `railgunProxies` and
  `minConfirmations`, show `planJournalLossAcceptance(report, bindings.journal)` to the user, then
  `acceptJournalLoss({ report, update: await provider.recoveryBindings(), userAcknowledged: true, now })`; encode,
  store and decode its inventory, restore again with it, and pass the new restore phase to `recoveryState`. Intents
  of the lost journal are then untracked (a signed copy may still land; paying the same recipient again can pay
  twice; see the recovery README "Accepting a lost journal").
- **Testkit.** The live harness stores `recoveryBindings({ previous, lastFullScan }).nextInventory` on every read.
- **Disclosures (docs items 1-4).** The descriptor names `@36bcf5ed` as the ABI transcription source (the Sepolia
  implementation commit comes from the deployment provenance). Fees are quoted only when the fee reads and their block
  fall in one block (`DeploymentCheck.feeFromBlock`; up to 3 reads, then `RPC_UNAVAILABLE`). The RPC provider is
  disclosed to see the pre-submission reads (root, nullifiers, gas estimate, simulation). A self-submitted private
  transfer discloses the payer's public address to the recipient.

### Capabilities

| Capability | 31337 (synthetic) | Sepolia candidate |
|---|---|---|
| deposit (shield) | supported, self-submission | supported, self-submission |
| private-transfer, withdrawal | supported, self-submission | requires-external-service (`eligibility-service`: a Private POI node; `indexer`: upstream quick-sync; `artifact-host`: circuit download); self-submission, plus relayed when a broadcaster client is configured |
| balance-read | supported | requires-external-service (`indexer`, `eligibility-service`) |
| eligibility-check | supported, always `not-required` (`poiRequired: false`, stated in the deployment) | requires-external-service |
| self-submission | supported. Disclosure: your public address pays gas and is publicly linked to the transaction | same |
| relayed-submission | unsupported (no broadcaster network locally) | requires-external-service (`broadcaster`, `p2p-network`). Upstream Waku broadcaster, not GhostPay. Needs explicit consent. Never a fallback |

### authorize, in order

1. `validateIntent`; the chain must be the deployment chain. Then, before any port, RPC or broadcaster call (W6-02):
   `assertBoundActivation` (approval bound to `deploymentDigest`, the deployment status and the provider version;
   authenticated by `approvalVerifier` off 31337), `requireOperation` (consent), and the reviewed quote
   (`assertPreparedOperation`; missing -> `CONSENT_REQUIRED`). A recorded intent -> `DUPLICATE_AUTHORIZATION`.
2. Fresh quote: asset, amount bounds (uint120), recipient (0zk for deposit and transfer; withdrawal through
   settlement-provider `canonicalRecipientAddress`, EIP-55 checked, zero and the proxy refused), `verifyDeployment`
   (including token `decimals()`), the gas estimate, and the broadcaster quote when relayed. It must be covered by the
   reviewed quote (`assertQuoteUnchanged`, plus deployment, fee bps and broadcaster terms): otherwise `QUOTE_CHANGED`
   before any journal write (W6-08). The authorized expiry is never later than the reviewed one.
3. Engine status (ready, same chain, proxy and POI mode as the pin) and the wallet pin: the engine's wallet must be
   `expectedWallet` (`ENGINE_MISMATCH`, W6-CRYPTO-02).
4. Deposit: exclusive `guard.acquire` (refused while another intent may be on chain), `populateShield`,
   `checkShieldTx`, gas ceiling (disclosed bound) and gas floor (chain estimate for the approval or shield, engine
   estimate for a shield behind an approval), allowance, `verifyDeployment` again (shield fee unchanged), then the
   activation and expiry re-check, then `authorized -> submitted`.
5. Spends: `sync` (watchdog, abortable), eligibility (`assertEligible`; off 31337 the engine must report exactly the
   pinned POI list keys, refreshed within `poiMaxAgeSeconds`), spendable balance >= amount + broadcaster fee, the
   recovery spend gate (`assertRailgunSpendSafeguards` with the journal's open intents; inventory wallet = pinned
   wallet), the retry rule (below), then exclusive `guard.acquire`, `proving`, and the port proves under the watchdog.
   Validation follows: `checkProved`, `checkTransact` (memo empty, annotationData 62 bytes), gas ceiling and floor,
   `verifyTransactProof`, `verifyDeployment` again (implementation swap or fee change during proving),
   `verifyTransactChainState`, then the activation and expiry re-check (W6-01). Only then `proving -> proved ->
   submitted`. A refusal moves the record to `failed`; an abort to `abandoned`; a watchdog timeout to `failed` with
   `PORT_TIMEOUT` (W5).
6. The record is written as `submitted` **before** the unsigned transaction is returned. The sealed payload holds the
   nullifiers, the note public key (deposit), keccak256 of every calldata handed out, the submitter, the head block
   and the disclosed net amount and fee.

Retry rule (W6-04): a new intent with the same payment content (`intentContentKey`) as an intent abandoned after
submission must spend at least one nullifier of each such attempt, in the same UTXO tree (`RETRY_NOT_EXCLUSIVE`;
R1-INT: the contract keys nullifiers per tree), so at most one can be included; it is refused while an abandoned attempt's nullifiers are spent (`NULLIFIER_SPENT`, reconcile first).
Deposits have no nullifiers: a deposit retry after abandon can shield twice (owner decision R1-W6-04-DEPOSIT).
R2: the content key is canonical (REG-02), and an abandoned attempt that another payment provably spent no longer
blocks (REG-03).

### reconcile

`reconcile({ intentDigest, txHash? })` re-runs `verifyDeployment`, then reads chain evidence. A receipt counts only
when its transaction is **bound** to the intent (W6-03): sent to the proxy, `keccak256(input)` is one of the recorded
calldata digests, and for self-submission `from` is the recorded submitter. Without a hash, the bound hash recorded by
an earlier reconcile is used (R2, REG-05). A deposit without a hash is found from the `Shield` logs of its note public
key between the submission block and head (RG-REC-06; at most 100,000 blocks); only a transaction bound to the intent
counts (R2, REG-06).
Depth = head - receipt block + 1; finality is `deployment.minConfirmations` (1 on 31337, at least 12 elsewhere, W6-10).

| Observation | Result (`status` / `evidence`) |
|---|---|
| Receipt not bound to this intent (other tx, other sender, other target) | `needs-scan` / `receipt-not-bound`; record unchanged |
| Bound success receipt that carries this intent's nullifiers (`Nullified`) or note (`Shield` npk) | `included`, then `confirmed` at depth. Not "delivered": the recipient's scan is not observed |
| Same, but the on-chain net amount or fee differs from the disclosure (`Unshield`, `Shield` fees) | `fee-discrepancy` (record `confirmed`, `feeCheck: 'discrepancy'`), W6-CRYPTO-04 |
| Bound success receipt without this intent's effect | `RECEIPT_INVALID` |
| Bound reverted receipt below depth | `pending` / `reverted-not-final` |
| Bound reverted shield at depth | `failed` |
| Bound reverted spend at depth, nullifiers unspent | `pending` / `reverted-replayable`: the proof stays valid and anyone with the calldata can resend it; never `failed`. `abandonable` once the submission is `minConfirmations` deep (R1-INT). From `included` (reorg) it steps back to `submitted` first (R2, FV2-03) |
| A nullifier is spent, and another payment provably spent it (R2, REG-03: another confirmed record of this journal, or a final proxy transaction without this intent's outputs) | `failed` / `nullifier-spent` |
| A nullifier is spent, and our own bound transaction is found from the `Nullified` logs | as a bound success receipt above |
| A nullifier is spent otherwise (any receipt state, or none) | `needs-scan` / `nullifier-spent`. Rescan the wallet; never retry blindly |
| A hash that is not bound to this intent but provably spent one of its notes (as above) | `failed` / `nullifier-spent` |
| No receipt, nothing spent | `pending` / `no-receipt`; `abandonable` once `minConfirmations` blocks passed since submission. `included` falls back to `submitted` (reorg) |
| Deposit search could not finish (beyond 100,000 blocks, too dense, more than 32 unbound candidates) | `pending` / `log-range-too-large`; `acknowledgedAbandonable` once deep (R2, REG-08). `included` falls back to `submitted` only when its recorded hash has no receipt |

### abandon (W6-04)

`abandon({ intentDigest, txHashes?, userAcknowledged: true })`. Before submission it always succeeds. After
submission it needs chain evidence: no receipt for any given hash, no bound `Shield` transaction for the note (deposit;
R2: third-party shields to the same note are ignored), no spent nullifier (spend), and at least `minConfirmations`
blocks since submission. R2 (REG-08): when the deposit search cannot finish, the user may pass
`acknowledgeIncompleteSearch: true` (evidence `searchIncomplete: true`, result `log-range-too-large`); a shield that
landed unseen then makes the retry pay twice, which the UI must say before asking. It records settlement-provider
`AbandonEvidence`; the intent stays watched, and `reconcile` still moves it to `included`/`confirmed` if the signed
transaction lands later.

R1-INT: the only receipt that does not refuse is the spend's own bound transaction (proxy, recorded calldata digest,
recorded submitter), reverted at least `minConfirmations` deep, with every nullifier still unspent. The provider then
records `RevertedReplayableAbandonEvidence` (`receiptFound: 'reverted-bound'`) and returns evidence
`reverted-replayable`. The old proof can still be replayed by anyone holding the calldata, so the record stays watched
and the retry rule applies: a retry of the same payment must spend one of the same notes (the contract reverts the
second transaction that spends a nullifier, so at most one lands), and no retry is accepted once those nullifiers are
spent. Any other receipt, a shield, an unbound or shallow revert, or a spent nullifier is `RECONCILIATION_REQUIRED`.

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
| Ciphertext count: commitments (NONE) or commitments - 1; every memo empty (`0x`), every annotationData exactly 62 bytes (R1, W6-CRYPTO-01) | L443, L467; engine 9.9.1 `note/memo.js` L111-131, `note/transact-note.js` L153-177 |
| Root, nullifiers and commitments < SNARK scalar field; proof coordinates < BN254 base field; no point at infinity. The base-field range check is load-bearing: snarkjs 0.7.6 checks on-curve only (W6-CRYPTO-08, pinned by a test) | `Verifier.sol` L87; EIP-197 |
| Unshield preimage: npk = recipient address, ERC-20 token = intent asset, subID 0, value = amount, last commitment = `Poseidon(npk, token, value)` | L443-L460, `hashCommitment` L202, `transferTokenOut` L315 |
| Transfer preimage is all zero | L467 (NONE path) |
| Each output note: `Poseidon(Poseidon(mpk, random), token, value)` equals its commitment. Recipient mpk from the 0zk recipient, change from the sender's own address, broadcaster fee note from the quote | engine `note/transact-note.ts`, `utils/poseidon` |
| Public signals `[merkleRoot, keccak256(abi.encode(boundParams)) % r, nullifiers..., commitments...]` | `Verifier.sol` `hashBoundParams` L63, `verify` L87 |
| Artifacts: the zkey and wasm SHA-256 **the port attests** equal the pin (a comparison of reported digests, not a measurement of the loaded bytes: the port contract requires hashing the bytes it loads, cache hits included, W6S-06). The real anchors: vkey canonical digest equals the pin, and contract `getVerificationKey(n, m)` equals the vkey (G2 Fp2 swapped) | `Verifier.sol` L50; upstream `formatVKey` |
| Proof: the injected verifier must return exactly `true`; a throw counts as invalid. The factory first runs a known-answer test (captured 01x02 proof accepted; a changed signal and a swapped proof refused) | snarkjs `groth16.verify` |
| Gas: the populated gas limit is at least the chain's `eth_estimateGas` from the submitter (and the engine estimate), and the total fits under the disclosed bound | W1c INFO |
| Token: `decimals()` on chain equals the asset policy's decimals | W1c INFO |
| `rootHistory[tree][root]`, `nullifiers[tree][n] == false` | L437; `Commitments.sol` |
| Simulation from the submitter, never from `0x...dEaD` | `Verifier.sol` L120, `Globals.sol` L10 |
| Shield: one ERC-20 request, token, value = gross amount, npk = `Poseidon(recipient mpk, random)`; approval is exactly `approve(proxy, amount)` | `RailgunSmartWallet.shield` L21; EP-RG-2 |
| Deployment: chain id, keccak of the proxy code, EIP-1967 implementation slot and its code hash, not paused, `shieldFee`/`unshieldFee` at or below the pin. The factory re-validates the deployment object (W1c D1b): off 31337 `poiRequired`, pinned `poiListKeys` and `minConfirmations >= 12` | EIP-1967; upstream `Proxy.sol`; `changeFee` cap L141 |
| POI lists (off 31337): the engine reports exactly `deployment.poiListKeys`, refreshed within `poiMaxAgeSeconds` (default 600) | shared-models 8.2.3 `proof-of-innocence.js` L37-44 (list key `efc6dd…9e88`) |
| Fees: `floor(amount * bps / 10000)` deducted for shield and unshield; no transfer fee | `getFee` L162, L258, L328 |

## Fees (FeeDisclosure)

Each quote lists:

- the protocol fee. `protocol-shield` / `protocol-unshield` are read from chain, exact, and deducted.
  `protocol-transfer` is an exact 0. The fee is the value **as of the quoted block** (`providerData.feeAsOfBlock`):
  the contract owner can raise it up to 50% before inclusion, and a signed RAILGUN transaction has no deadline.
  `reconcile` compares the included fee and net amount with the disclosure (`fee-discrepancy`, W6-CRYPTO-04).
- `network-gas`: bounded `0..gasLimit * maxFeePerGas`. A deposit adds 100,000 gas for the approval. When relayed
  the user's public wallet pays no gas, so this is an exact 0.
- `broadcaster` (relayed only): exact quote, paid on top from the private balance.
- `ghostpay-service`: an **exact 0, not applied**, because decision D5 is open.

The populated transactions must fit under the disclosed gas bound, or the adapter refuses with `AMOUNT_MISMATCH`.

## Error codes

Every refusal is a `SettlementError`. `RailgunSettlementError.reason` gives the precise cause:

| reason | code | meaning |
|---|---|---|
| PORT_OUTPUT_INVALID, ADDRESS_INVALID, DEPLOYMENT_INVALID, CALLDATA_INVALID, TARGET_MISMATCH, VKEY_MISMATCH, ARTIFACT_MISMATCH, PROOF_INVALID, COMMITMENT_MISMATCH, RECIPIENT_MISMATCH, ROOT_UNKNOWN, RECEIPT_INVALID, GAS_BELOW_ESTIMATE | INVALID_INPUT | untrusted data failed a check |
| RECIPIENT_INVALID | RECIPIENT_INVALID | withdrawal recipient not a canonical 0x address (bad EIP-55 checksum, zero, the proxy, a 0zk address) |
| TOKEN_DECIMALS_MISMATCH | ASSET_INVALID | the token's `decimals()` differs from the asset policy |
| AMOUNT_MISMATCH | FEE_CONSERVATION | value or gas differs from the intent or disclosure |
| QUOTE_CHANGED | QUOTE_CHANGED | the fresh quote is not covered by the reviewed one |
| UNSUPPORTED_SHAPE, UNSUPPORTED_ASSET_TYPE | CAPABILITY_UNSUPPORTED | multi-transaction batch, unpinned circuit, non-ERC-20 |
| DEPLOYMENT_NOT_PINNED | PROVIDER_CHAIN_UNSUPPORTED | no single deployment for the chain |
| CHAIN_MISMATCH | CHAIN_NOT_ALLOWED | the RPC or calldata is for another chain |
| CODE_HASH_MISMATCH, IMPLEMENTATION_CHANGED, FEE_ABOVE_PIN, ENGINE_MISMATCH | ACTIVATION_REFUSED | what runs on chain or in the engine is not what was pinned (ENGINE_MISMATCH includes another wallet) |
| CONTRACT_PAUSED, ABORTED | CAPABILITY_BLOCKED | the contract is paused, or the caller aborted |
| RPC_UNAVAILABLE, WALLET_UNAVAILABLE, SYNC_FAILED, BROADCASTER_UNAVAILABLE, PROOF_GENERATION_FAILED, PORT_TIMEOUT | DEPENDENCY_UNAVAILABLE | a dependency is unavailable or a port call exceeded its watchdog |
| NULLIFIER_SPENT, RETRY_NOT_EXCLUSIVE | RECONCILIATION_REQUIRED | an input is already spent, or a retry would not exclude the abandoned attempt |
| INSUFFICIENT_BALANCE, BROADCASTER_FEE_TOO_HIGH | AMOUNT_OUT_OF_BOUNDS | |
| QUOTE_EXPIRED | QUOTE_EXPIRED | intent, quote or broadcaster quote expired |
| POSEIDON_VECTOR_MISMATCH, VERIFIER_KAT_FAILED | RUNTIME_UNSUPPORTED | the Poseidon library or the injected verifier failed its known-answer test |

The recovery spend gate refuses with settlement-provider `RECOVERY_SAFEGUARD_UNMET` (recovery `reason`).
Messages are fixed text or public data. They never contain amounts, addresses, notes, nullifiers, proofs or keys.

## Privacy statements

`guarantees(op, mode)` follows the upstream design and the phase-1 local evidence. In summary:

- Shields and unshields are public: address, token, amount and time.
- A private transfer keeps amount, token and both 0zk parties off chain.
- Self-submission links the gas-paying public address to the transaction.
- The RPC provider, the POI node (Sepolia), the quick-sync indexer and the artifact host (Sepolia spends), the
  broadcaster and Waku peers (when relayed) see IP address and timing.
- R2 (docs 3): with self-submission the RPC provider also sees the pre-submission reads before anything is sent:
  the Merkle root and nullifier checks, the gas estimate and the simulated call from the sender's address, which carry
  the amount and asset of a deposit and the recipient, amount and asset of a withdrawal.
- R2 (docs 4): a self-submitted private transfer shows the payer's public (gas-paying) address to the recipient, who
  can find the transaction that created the note. This is an inference from the transaction model [UNVERIFIED in
  engine code]; it is disclosed to fail closed. A relayed transfer does not show it.
- The POI node also receives the blinded commitments of the user's notes after every scan, which can link a deposit
  to its depositor and a sender to a recipient (RG-PRIV-01; `guarantees` lists it as an observer of those links).
- The upstream engine stores decrypted notes unencrypted in its local database unless the integration supplies an
  encrypting or in-memory store (RG-PRIV-02: disclosed in every guarantee; port contract on `RailgunEnginePort`).
  R1-INT: each guarantee lists these items under `atRest` for the `local-device` observer (settlement-provider
  `LocalObserver`): parties, amount, asset, timing and balance, plus the links and fee the operation creates.
- "Confirmed" means included at the pinned depth, not that the recipient scanned or decrypted the note.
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
node packages/settlement-railgun/scripts/capture-fixtures.mjs --work /tmp/rg-capture
# harness defaults to <repo>/tools/railgun-qualification; override with RG_HARNESS=/path/to/harness
```

It needs anvil/forge and the harness `node_modules`, and talks only to the local anvil it starts.
`calldata.test.ts` runs the real `snarkjs.groth16.verify` (resolved with Node resolution from `RG_HARNESS` or
`<repo>/tools/railgun-qualification`, which reaches the root-lockfile snarkjs 0.7.6; test-time import only, not a
package dependency) against the capture and the verifier known-answer test. When snarkjs cannot be resolved the test
is reported as **skipped** with the reason in its name; `REQUIRE_SNARKJS=1` turns the skip into a failure (W6S-05).
The other tests replay the proofs snarkjs verified at capture time.

## Not verified locally

- **Ciphertext recoverability**: the shield and commitment ciphertexts are not decrypted here (that needs viewing
  keys, and checking the blinded viewing keys would need EC arithmetic, which this package must not implement).
  Whether the recipient can find and spend a note can only be shown by a payee-side scan after inclusion. Memo and
  annotationData are bounded. `confirmed` is therefore worded as included, not delivered (W6-CRYPTO-01, R1 owner
  decision).
- **Private POI**: `verified` comes from the engine's POI balance buckets (port output). The adapter checks the
  engine's pinned list keys and refresh time but does not verify POI proofs itself. The documented Sepolia aggregator was unreachable in phase 1, and the SDK has no default POI node.
  [UNVERIFIED end to end on Sepolia]
- **Sepolia candidate**: the pins come from a read-only snapshot (block 12349130). The implementation bytecode
  matches upstream @4beb117f (solc 0.8.17) modulo library links and metadata (`evidence/provenance-sepolia.json`,
  block 12348244), not the harness pin @36bcf5ed (owner decision OD-06). Nothing was ever broadcast to Sepolia. USDC
  is not approved.
- **Broadcaster**: only the port contract and its refusals are tested (fake client). The Waku network was not used.
- **Artifact bytes**: the adapter compares the digests the port reports; it cannot see the bytes the prover loaded
  (ACCEPTED-RESIDUAL W6S-06 / W6-CRYPTO-06). Soundness does not depend on it (pinned vkey, on-chain key, verifier).
- **Port timeouts**: the watchdog abandons a hung port call and aborts its signal; whether the engine actually stops
  its worker depends on the port honouring the signal.
- **Multi-transaction batches** (several trees or tokens), relay-adapt flows (native ETH, unshield-to-origin) and
  NFTs are refused, not supported.

## Tests

`npm test -w @ghostpay/settlement-railgun` (vitest with v8 coverage, thresholds 95/90/95/95). Test files:

- `poseidon.test.ts` and `core.test.ts`: library parity, artifacts, deployments, port validators.
- `calldata.test.ts`: decoding, every refusal, proofs, chain state.
- `provider.test.ts`: conformance and negative cases.
- `remediation-r1.test.ts`: one regression test per R1 finding id (W6, RG, W6S, W1c extras, W5).
- `integration-r1.test.ts`: the provider wired to `src/recovery` (branded backup, local fields, journal view and
  count, `recoveryBindings` round trip through `buildInventory` and `restoreRailgunWallet`, Sepolia-shaped depth),
  the reverted-replayable abandon and retry rule, and `atRest`.
- `remediation-r2.test.ts`: one regression test per R2 finding id (W6 pass 2: REG-*, FV2-*, W6-12, W6-CRYPTO-03,
  R1-VERIFIER-KAT, R1-ABANDON-SCAN, REG-4) and docs items 1-4.
- `integration-r2.test.ts`: the R2 adapter wired to the R2 recovery API (`nextInventoryFrom` through the bindings, a
  rolled-back journal, gate details, the journal-loss exit end to end through restore and `acceptJournalLoss`).
- `recovery/remediation-r2.test.ts`: the recovery module's R2 tests (FV-01, REG-1/2/3/4/5, REG-INFO-3, DOCS-6).
- `fuzz.test.ts`: seeded fast-check, 13,000 generated cases.
