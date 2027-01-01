# @ghostpay/settlement-railgun

RAILGUN V2 adapter for `@ghostpay/settlement-provider`. It is **dormant**: the descriptor has `enabledByDefault: false`
and maturity `research`. `authorize` refuses with `PROVIDER_DISABLED` unless an owner approval record is supplied.
Only the local anvil chain (31337, synthetic deployments the caller injects) and a Sepolia **candidate** are known.
The adapter never signs, never broadcasts and never holds an EOA key or RAILGUN spending key. It returns unsigned
transactions for the user's own wallet, or for the upstream broadcaster client the user chose. Mainnet is refused
everywhere.

Status: research code. It has no audit. Privacy statements are limited to what the section "Privacy statements" lists.
R1 (W6 remediation, provider version 0.2.0) changed the public API; see "R1 breaking changes" below. R2 (W6 pass 2,
provider version 0.3.0) changed it again; see "R2 changes".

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
| `request/errors.ts` | `RailgunRequestError` (a `SettlementError` with a `reason`) and the provider code of each reason. |
| `request/request.ts` | Detached payment request: canonical text, signature, digest. |
| `request/match.ts` | `matchRequestToInvoice`: binds a verified request to one invoice. |
| `request/view.ts` | Texts for a refused request (payer and seller) and the disclosure for the request text. |
| `runtime/protocol.ts` | Message protocol v1 between the app and the isolated RAILGUN runtime worker: closed schemas, limits, error codes. `protocol.vectors.json` holds the cases both validators share. |
| `runtime/client.ts` | `createRuntimeClient`: `RailgunEnginePort`, `ProofVerifier`, wallet and recovery calls over one `MessagePort`. |
| `runtime/json-rpc-reader.ts` | `createChainReader`: a `ChainReader` over JSON-RPC that checks every answer. |
| `runtime/restore-port.ts` | `createRuntimeRestorePort`: the `RailgunRestorePort` for `restoreRailgunWallet`. |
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
  approvalVerifier,      // authenticates the approval; required off 31337; called for every authorize
  broadcaster,           // optional upstream Waku client; without it relayed submission is unsupported
  operations,            // optional subset of deposit | private-transfer | withdrawal
  timeouts,              // optional watchdog per port call kind (call 30 s, sync 15 min, prove 10 min, verify 2 min)
});
const reviewed = await provider.prepareWithdrawal(intent);   // read-only quote the user reviews
const sub = await provider.authorize(intent, { from, acknowledged, reviewed, repeatPayment, signal, onProgress });
// sub.transactions: unsigned; the user's wallet signs and sends them.
await provider.reconcile({ intentDigest: sub.intentDigest, txHash, searchFromBlock, previous }); // the last three are optional
await provider.abandon({ intentDigest, txHashes, userAcknowledged: true, acknowledgeUnsearched, acknowledgeMatchingDeposit }); // see below
const bindings = await provider.recoveryBindings({ previous }); // journal view and intents for src/recovery (R1-INT)
```

The factory reads every option once and uses that copy (R2, REG-07). To change or withdraw an option, build a new
provider and drop the old one. To withdraw an approval from a running provider, let `approvalVerifier` refuse it.
`authorize`, `reconcile`, `abandon` and the queries read each argument field once, before their first await (R2, REG-01).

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
- `RAILGUN_PROVIDER_VERSION` became `0.2.0`; owner approvals name the version.

### R1 integration changes (wiring to `src/recovery`)

- `RailgunRecoveryState.backupConfirmation` is a branded `VerifiedBackupConfirmation` (from `confirmRailgunBackup`, a
  restore report or `decodeBackupConfirmation`); a look-alike object is `BACKUP_UNCONFIRMED`. `local` must carry
  `walletFingerprint` and `scannedFromBlock` (recovery R1). The provider passes the recovery gate a validated view of
  **every** journal record (released included) and the record count, so a stale inventory blocks spends.
- `provider.recoveryBindings()` returns `RailgunRecoveryBindings`: `journal` (`JournalView[]`), `journalRecordCount`,
  `intents` (`InventoryIntent[]` of every non-final record, with the recorded `txKeccak`, deposit `npk`, spend
  nullifiers and, once reconciled, `txHash` and `includedBlock`), `railgunProxies` and `minConfirmations` for
  `restoreRailgunWallet`, and `ownActivity` (first and last included block) for the inventory chain record. The
  integration re-exports the inventory after every journal write, from these bindings **and** the previous inventory:
  see "Exporting the inventory".
- The sealed journal payload has optional `txHash` and `includedBlock` (written when a bound receipt is reconciled).
  Older payloads still open.
- `abandon` accepts a spend whose bound transaction reverted at depth with its nullifiers unspent and records
  settlement-provider `RevertedReplayableAbandonEvidence`; `reconcile` reports such a record `abandonable`.
- Every guarantee carries `atRest` (`local-device`): what the engine stores in plaintext on the device (`atRestFor`).

### R2 changes (W6 pass 2)

- `RAILGUN_PROVIDER_VERSION` is `0.3.0`; an approval for `0.2.0` does not activate it.
- `AuthorizeContext.repeatPayment?: boolean` and the reason `REPEAT_PAYMENT`: see "Retry and repeat rules".
- `reconcile` takes `searchFromBlock?: number`. It reads the recorded hash when none is given, finds the transaction
  that spent the notes, and can end an attempt as `failed` with evidence `nullifier-spent`.
- `abandon` takes `acknowledgeUnsearched?: true` (deposits). Its evidence can be `log-range-too-large`.
- `ReconcileResult.matchingDeposit?: true` and `abandon({ acknowledgeMatchingDeposit?: true })` (AB2-NEW-07): a shield of exactly
  this deposit is on chain in a transaction that cannot be bound to it. See "reconcile" and "abandon".
- `reconcile` takes `previous?: VerifiedRailgunInventory` and repairs a record whose payload does not open any more
  (AB2-NEW-03). See "Exporting the inventory".
- `readLogs` returns `{ logs, complete }` (`LogRead`) in place of an array or null (AB2-NEW-02).
- `recoveryBindings` takes `{ previous?: VerifiedRailgunInventory }` and returns `unreadable: readonly string[]`.
- **Journal ports must store `JournalRecord.sealedFor`** (settlement-provider R2). It names the version and state a
  payload was sealed for when a journal move kept the payload. A port that drops it makes such a payload unreadable.
- The sealed payload has the optional fields `commitments` (the output notes of a spend), `token` (deposits) and `searchFrom` (only
  after a repair). Older payloads still open.
- Disclosures (`RAILGUN_DISCLOSURE_TEXT`, `guarantees`): the RPC provider sees the gas estimate, the simulation, the merkle root and the nullifiers
  before submission (DOC-3). The payee of a self-submitted private transfer can see the payer's public address (DOC-4).

### R3 changes (third pass)

- `ReconcileResult.possiblyPaidIn?: string` and `abandon({ acknowledgePossiblyPaid?: true })` (AB2-R3-02): a final transaction
  spent the notes and nothing left on this device tells whether it was this payment. See "abandon". The abandoned record
  then answers `authorize` of the same payment with `REPEAT_PAYMENT`, which so far only a confirmed payment did.
- `recoveryBindings` also lists a **confirmed** payment while it shares a note with a watched one, in this journal or in
  `previous` (C2V2-04).
- `readLogs` takes `newestFirst?: boolean` and searches a large range in fewer queries (AB2-R3-06). A range that was refused by
  chance is asked again (R3SR-V2-02).
- The sealed payload has the optional fields `landedHash` (only after a repair) and `possiblyPaid`. Older payloads still open.

### Changes of the wave 5 review

- `ReconcileResult.transactionHash?: string` (W5-REQUEST-4): the hash of the transaction that made the payment, once it is on chain. It
  can differ from the hash that the wallet named, for example after a speed-up in the wallet. Show this one.
- A deposit quote reads `tokenBlocklist` of the contract and refuses with the reason `TOKEN_BLOCKED` (W5-LEADS-2). Transfers and
  withdrawals do not read it: in the contract source used here only `shield` checks the list. A deployment without this view gives no
  deposit quote (`RPC_UNAVAILABLE`).

### Exporting the inventory

After every journal write, build the next inventory with the recovery module's `nextInventoryFrom`
(`src/recovery/README.md`) from the last verified inventory and the bindings:

```ts
const next = nextInventoryFrom(previous, { chainId, ...(await provider.recoveryBindings({ previous })) });
```

Never build it from the bindings alone (R2, REG-4). The bindings know only the journal on this device. After that
journal was lost or replaced they look complete, and a payment that is still in flight is forgotten. The next inventory
must keep each non-final intent that this journal does not know, must not lower `journalRecordCount`, and must keep
`journalCoverage: 'lost'`.

`unreadable` lists records whose payload does not open (damaged storage, or another key). Such an open record keeps the
evidence it has in `previous`. Without any evidence it is exported empty, and the spend gate stays closed. When the
sealer itself does not work (a locked vault), the call fails with `WALLET_UNAVAILABLE` and exports nothing.

The way on for such a record that may be on chain, or that is watched, is `reconcile({ intentDigest, previous })` (AB2-NEW-03):

- It takes the nullifiers or the note key, the calldata digests and the hash from the inventory and writes them as the new payload.
  The state does not change. Then it reconciles as usual, and `abandon` works again.
- The old payload is lost after that. So the call first checks that the sealer works and asks once more for the old payload.
- The inventory does not hold the submission block. The depth for `abandon` counts from the repair. Logs are searched from
  the newest block back to the wallet creation block, at most 100,000 blocks (AB2-R3-06); if that does not cover everything, the search
  counts as not complete. The creation block ends the range only where the recovery scan plan of `previous` starts from it:
  a first activity is recorded and is not below it (AB2-R3-01, R3SR-V2-01). An included payment alone does not prove it.
- A hash that the inventory holds together with its block counts as judged: it is this payment, whoever sent the transaction,
  as long as its receipt still carries the notes or the deposit (AB2-R3-02).
- The inventory does not hold the amount either. There is no fee check, and any shield to the note that is not bound to the
  deposit counts as a matching one. It does not hold the outputs of a spend, so another transaction that spent the notes may
  or may not be this payment: see `possiblyPaidIn` under "abandon".
- Without evidence in `previous` it refuses with `RECONCILIATION_REQUIRED` and changes nothing. So never replace the last inventory with one
  built without `previous`.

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
   settlement-provider `canonicalRecipientAddress`, EIP-55 checked, zero, the proxy and every token of the policy refused, W4-FUNDS-1), `verifyDeployment`
   (including token `decimals()`), the gas estimate, and the broadcaster quote when relayed. It must be covered by the
   reviewed quote (`assertQuoteUnchanged`, plus deployment, fee bps and broadcaster terms): otherwise `QUOTE_CHANGED`
   before any journal write (W6-08). The authorized expiry is never later than the reviewed one.
3. Engine status (ready, same chain, proxy and POI mode as the pin) and the wallet pin: the engine's wallet must be
   `expectedWallet` (`ENGINE_MISMATCH`, W6-CRYPTO-02). The same payment already confirmed -> `REPEAT_PAYMENT`, unless
   `repeatPayment: true`.
4. Deposit: `balanceOf` of the public wallet covers the amount (`INSUFFICIENT_BALANCE`, W4-FUNDS-3), exclusive `guard.acquire` (refused while another intent may be on chain), `populateShield`,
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
   nullifiers, the output commitments (spend), the note public key (deposit), keccak256 of every calldata handed out,
   the submitter, the head block and the disclosed net amount and fee.

#### Retry and repeat rules

Two intents are the same payment when operation, chain, token, amount and recipient are equal. A 0zk recipient counts by
its decoded keys, not by its text: another network prefix in the address, letter case, and the submission mode make no
difference (R2, REG-02). The operation does count: a deposit to a 0zk address and a private transfer to it are two
payments.

Repeat (R2, REG-09): a payment that is already confirmed is refused with `REPEAT_PAYMENT`, and so is one that was given up
as possibly paid (AB2-R3-02). Ask the user, then call again with `repeatPayment: true`. This never opens a payment that is still pending (`RECONCILIATION_REQUIRED`).

Retry (W6-04): a new intent with the same payment content (`intentContentKey`) as an intent abandoned after
submission must spend at least one nullifier of each such attempt, in the same UTXO tree (`RETRY_NOT_EXCLUSIVE`;
R1-INT: the contract keys nullifiers per tree), so at most one can be included; it is refused while an abandoned attempt's nullifiers are spent (`NULLIFIER_SPENT`, reconcile first).
Deposits have no nullifiers: a deposit retry after abandon can shield twice (owner decision R1-W6-04-DEPOSIT).

### reconcile

`reconcile({ intentDigest, txHash?, searchFromBlock? })` re-runs `verifyDeployment`, then reads chain evidence. It looks
at the given hash, then at the hash recorded by an earlier reconcile (R2, REG-05), then at the logs. A receipt counts only
when its transaction is **bound** to the intent (W6-03): sent to the proxy, `keccak256(input)` is one of the recorded
calldata digests, and for self-submission `from` is the recorded submitter. A deposit without a hash is found from
its `Shield` log (note public key) between the start of the search (below) and head (RG-REC-06). Anyone can shield to a public note
key, so a shield of another token or amount in somebody else's transaction is skipped (R2, REG-06). Two cases are not skipped:

- A shield with the same token and the same amount before fees (AB2-NEW-07). A wallet that wraps calls (a smart account) can have sent
  this deposit in a transaction with other calldata. The result is `needs-scan` with `matchingDeposit: true`.
- A shield whose transaction the RPC does not return (AB2-NEW-01). With the same token and amount it is a match as above; otherwise the
  search counts as not complete.

The search starts at the submission block, or at `searchFromBlock`. A reorganisation can put the transaction below the submission
block, so the `minConfirmations` blocks below it are read too, with their own queries (W4-FUNDS-2). A `searchFromBlock` above the submission block leaves
blocks out: then "not found" counts as an incomplete search, also when the range is short. For a spend whose notes are spent, the blocks after the first window are searched too, the newest first, in at
most four more windows (about 8 weeks at 12 s): a wallet can send a transaction long after it was handed out. This stops at the first window that
the provider does not serve in full, and does not run when `searchFromBlock` is given. The limits below count for each window.

Log searches are bounded (R2, REG-08, REG-08b): at most 100,000 blocks from that start or from `searchFromBlock`,
256 queries and 10,000 logs per query. The blocks below the submission block do not count into the 100,000. The first queries find the widest span that the provider answers (5,000 blocks at
most), and the later ones keep it (AB2-R3-06). A refused range of a span that was answered before is asked up to three times
in a row, without a pause, and then split in half; the next range has the old span again (R3SR-V2-02). A single block that
still fails is left out, and three of them in a row end the search. An RPC that refuses many calls can still use up the queries. What was read always counts (AB2-NEW-02): the own
transaction in it confirms the payment and refuses `abandon`. A search that did not cover its range is never read as
"not on chain"; it gives `log-range-too-large`. For an older payment pass its `txHash`, or a `searchFromBlock` near it.

Depth = head - receipt block + 1; finality is `deployment.minConfirmations` (1 on 31337, at least 12 elsewhere, W6-10).

| Observation | Result (`status` / `evidence`) |
|---|---|
| Receipt not bound to this intent (other tx, other sender, other target), or its transaction cannot be read; notes unspent | `needs-scan` / `receipt-not-bound`; record unchanged. When you named the hash, call again without it: the answer is then about the payment itself |
| Another sender's copy of this calldata reverted, named by the caller or recorded, or the recorded transaction is another one that reverts now (a wrapper) | It moved nothing. At depth it is ignored, and a recorded hash is removed (AB2-R3-03). Below depth the hash is kept, because the transaction can be mined again with success, and `abandonable` is false (R3SR-V2-05). The other rows then decide |
| No own transaction, but a matching deposit in the logs | `needs-scan` / `receipt-not-bound` with `matchingDeposit: true`. `included` falls back to `submitted` when its recorded receipt is gone (AB2-NEW-07) |
| Bound success receipt that carries this intent's nullifiers (`Nullified`) or note (`Shield` npk) | `included`, then `confirmed` at depth. Not "delivered": the recipient's scan is not observed |
| Same, but the on-chain net amount or fee differs from the disclosure (`Unshield`, `Shield` fees) | `fee-discrepancy` (record `confirmed`, `feeCheck: 'discrepancy'`), W6-CRYPTO-04 |
| Bound success receipt without this intent's effect | `RECEIPT_INVALID` |
| Bound reverted receipt below depth | `pending` / `reverted-not-final` |
| Bound reverted shield at depth | `failed`, when the logs show no other copy of it. The same calldata can be sent twice: a copy that landed is the deposit; a search that is not complete or fails (AB2-R3-04), or a match, keeps the record open (AB2-NEW-09). Residual (AB2-R3-08): `failed` is final. When the user sends the old calldata again later, from the wallet's own list for example, and it lands, the record still says `failed`. Tell the user to discard the reverted transaction. The money goes to their own balance |
| Bound reverted spend at depth, nullifiers unspent | `pending` / `reverted-replayable`: the proof stays valid and anyone with the calldata can resend it; never `failed`. `abandonable` once the submission is `minConfirmations` deep (R1-INT). `included` falls back to `submitted` first (reorg; R2, FV2-03) |
| A nullifier is spent, and the transaction that spent it carries this intent's own outputs (sent by anyone, or through another contract) | as a bound success receipt: `included`, then `confirmed` (R2, REG-03) |
| A nullifier is spent at depth by a transaction with other inputs or outputs | `failed` / `nullifier-spent`: this attempt can never land. The payment can be made again (R2, REG-03) |
| A nullifier is spent at depth by a transaction with the same notes, and the payload does not know the outputs (after a repair, or an older payload) | `needs-scan` / `nullifier-spent` with `possiblyPaidIn`, its hash. `included` falls back to `submitted` first. Only the user can tell; `abandon` with `acknowledgePossiblyPaid` ends it (AB2-R3-02) |
| A nullifier is spent, spender not found, not final or not clear | `needs-scan` / `nullifier-spent`. Rescan the wallet; never retry blindly. Pass the spender's `txHash` or `searchFromBlock` if known |
| No receipt, nothing spent | `pending` / `no-receipt`; `abandonable` once `minConfirmations` blocks passed since submission. `included` falls back to `submitted` (reorg) and keeps the recorded hash, which later calls read again (AB2-NEW-05) |
| No receipt, and the `Shield` search was not complete | `pending` / `log-range-too-large`; `abandonable` is false. An `included` record keeps its state (`needs-scan`), unless its recorded receipt is gone (R2, REG-05) |

How a spender is judged (R2, REG-03; Railgun-Privacy/contract @36bcf5ed `RailgunLogic.sol` L503, L513): the contract
refuses a nullifier twice and emits one `Nullified` event per RAILGUN transaction with all of its nullifiers, and
`Transact` with the inserted output notes. A different nullifier list is another proof. The same list with our recorded
outputs is our proof; with none of them it is another. An unshield without change is told by its `Unshield` event. The
spender must also be read as spent on chain. Anything else changes nothing. Candidates are the given hash, the recorded
hash, other payments in this journal that share a note, and the `Nullified` logs. The answers come from the RPC provider.

### abandon (W6-04)

`abandon({ intentDigest, txHashes?, userAcknowledged: true, acknowledgeUnsearched?, acknowledgeMatchingDeposit?, acknowledgePossiblyPaid? })`. Before submission it always
succeeds, also when the payload cannot be opened. After submission it needs chain evidence: no receipt for any given or
recorded hash, no own or matching `Shield` log for the note (deposit), no spent nullifier (spend), and at least `minConfirmations` blocks since submission. It records settlement-provider
`AbandonEvidence`; the intent stays watched, and `reconcile` still moves it to `included`/`confirmed` if the signed
transaction lands later.

R1-INT: the only receipt that does not refuse is the spend's own bound transaction (proxy, recorded calldata digest,
recorded submitter), reverted at least `minConfirmations` deep, with every nullifier still unspent. The provider then
records `RevertedReplayableAbandonEvidence` (`receiptFound: 'reverted-bound'`) and returns evidence
`reverted-replayable`. The old proof can still be replayed by anyone holding the calldata, so the record stays watched
and the retry rule applies: a retry of the same payment must spend one of the same notes (the contract reverts the
second transaction that spends a nullifier, so at most one lands), and no retry is accepted once those nullifiers are
spent. Any other receipt, a shield, an unbound or shallow revert, or a spent nullifier is `RECONCILIATION_REQUIRED`. So do
not name another sender's reverted copy in `txHashes`: `reconcile` ignores it (R3SR-V2-05), and `abandon` works without it.

R2 (REG-08): when the `Shield` search of a deposit cannot cover the range from submission to head, `abandon` refuses with
`RECONCILIATION_REQUIRED`. The user can still stop waiting: with `acknowledgeUnsearched: true` it records
`AbandonEvidence.searchIncomplete` and returns evidence `log-range-too-large`. Before that, tell the user: "This deposit
may already be on chain. If you deposit again, both can go through." The flag replaces nothing else: an own shield that
was found, a receipt, or too few blocks since submission still refuse. It has no effect on spends. The record stays
watched, and `reconcile` with the hash or `searchFromBlock` still records a late or missed inclusion.

AB2-NEW-07: when the search finds a matching deposit, `abandon` refuses with or without `acknowledgeUnsearched`. Only
`acknowledgeMatchingDeposit: true` goes on; it covers a search that is not complete too. Before that, tell the user: "A deposit of this amount to
your private balance is already on chain. It is most likely this one. If you deposit again, you deposit twice." The evidence is then
`receipt-not-bound`, and `AbandonEvidence.matchingDeposit` is recorded. Do not name the matching transaction in `txHashes`: a
hash that has a receipt always refuses.

AB2-NEW-09: a hash of the deposit's own reverted transaction does not refuse when a second copy cannot be ruled out (a search that is not
complete, or a match, each with its acknowledgement). When the search is complete and finds nothing, `reconcile` closes the record as `failed`.

AB2-R3-02: a spend whose notes a final transaction spent can never land, but after a repair nobody can tell whether that
transaction was this payment. `reconcile` then returns `possiblyPaidIn`. With `acknowledgePossiblyPaid: true` the user ends it, also
when the record is watched already. Before that, show the hash and tell the user: "This payment may already have been made. Check with the
recipient before you pay again." The provider records settlement-provider `PossiblyPaidAbandonEvidence`
(`receiptFound: 'spender-unattributed'`, `possiblyPaid: true`), and the evidence of the result is `nullifier-spent`. The state is
`abandoned`, never `failed`. The flag refuses while the spender is not final, not found, or can be told apart. When a search does not reach
the spender, name its hash in `txHashes`. The mark goes into the inventory (`InventoryIntent.possiblyPaid`), so a restore does not ask
again. Better evidence that turns up later still confirms the payment.

### Isolated runtime (`src/runtime`)

The RAILGUN SDK runs in a worker outside this package (`tools/railgun-runtime`). This package holds only the protocol and the app side of it. No SDK code and no DOM type is imported. The runtime works on chain 31337 only.

- The worker is not trusted. The client checks the shape of every message and the provider checks its meaning. A message that breaks the protocol ends the worker.
- A request holds at most 64 KiB and a reply at most 1 MiB, counted over texts and buffers. A message is at most 6 levels deep and holds at most 512 values.
- Seed words cross the port as bytes, in `wallet.import` and `wallet.derive` to the worker and once back in the answer to `wallet.create`. No other answer has a field for free text, bytes or a list of words. A hostile worker could still write words as numbers or calldata.
- One call runs at a time and at most 32 wait. One more is refused with `busy`. Do not poll while the state is `busy`.
- An abort of a sync, a scan or a proof ends the worker, because it cannot stop its work. Start it again and load the wallet.
- `scan` writes one checkpoint after the other. When it ends early, no further checkpoint starts, and it rejects when the running one is done, at the latest after 5 s (`timeouts.checkpoint`). A checkpoint that fails while the worker scans ends the worker. One that fails after the worker has answered rejects the scan, and the runtime stays `ready`.
- `wallet.wipe` runs in a fresh worker that is not booted, so it also works when the store is corrupt.
- When `wallet.create` is stopped or runs out of time, the wallet may be stored although nobody has seen its words. The next start says `wallet: true`. `wallet.wipe` is the only way on.
- The verifier runs in the same worker as the prover. It is not an independent check. The independent checks are the key read from the contract and the simulated call.
- In a restore, the head, nullifiers, receipts and shield events come from the chain reader, never from the worker. Wait until an interrupted restore has rejected before you start the next one.

## Checks and their sources

Upstream sources: Railgun-Privacy/contract @36bcf5ed (`contracts/logic/*.sol`); `@railgun-community/engine` 9.9.1
and `wallet` 11.3.5 in the W1 harness. The ABI and the checks were transcribed from that commit. It is not the code of
every deployment: each deployment's `provenance` names its own (Sepolia: @4beb117f, see "Not verified locally"; DOC-1).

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
| Proof: the injected verifier must return exactly `true`; a throw counts as invalid. The factory first runs a known-answer test (captured 01x02 proof accepted; a changed signal and a swapped proof refused) on the same function that later checks every spend (R2, REG-07). It catches a wrong or stubbed verifier, not one built to pass the test and lie later | snarkjs `groth16.verify` |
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
  `protocol-transfer` is an exact 0. The fee is the value **as of the quoted block** (`providerData.feeAsOfBlock`).
  That block is read before the fee, so the label is never newer than the value (R2, DOC-2). Later changes stay possible:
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
| RECIPIENT_INVALID | RECIPIENT_INVALID | withdrawal recipient not a canonical 0x address (bad EIP-55 checksum, zero, the proxy, a token contract of the policy, a 0zk address) |
| TOKEN_DECIMALS_MISMATCH | ASSET_INVALID | the token's `decimals()` differs from the asset policy |
| AMOUNT_MISMATCH | FEE_CONSERVATION | value or gas differs from the intent or disclosure |
| REPEAT_PAYMENT | DUPLICATE_AUTHORIZATION | the same payment is already confirmed; needs `repeatPayment: true` (R2, REG-09) |
| QUOTE_CHANGED | QUOTE_CHANGED | the fresh quote is not covered by the reviewed one |
| UNSUPPORTED_SHAPE, UNSUPPORTED_ASSET_TYPE | CAPABILITY_UNSUPPORTED | multi-transaction batch, unpinned circuit, non-ERC-20 |
| DEPLOYMENT_NOT_PINNED | PROVIDER_CHAIN_UNSUPPORTED | no single deployment for the chain |
| CHAIN_MISMATCH | CHAIN_NOT_ALLOWED | the RPC or calldata is for another chain |
| CODE_HASH_MISMATCH, IMPLEMENTATION_CHANGED, FEE_ABOVE_PIN, ENGINE_MISMATCH | ACTIVATION_REFUSED | what runs on chain or in the engine is not what was pinned (ENGINE_MISMATCH includes another wallet) |
| CONTRACT_PAUSED, TOKEN_BLOCKED, ABORTED | CAPABILITY_BLOCKED | the contract is paused, the contract takes no new deposits of this token (`tokenBlocklist`), or the caller aborted |
| RPC_UNAVAILABLE, WALLET_UNAVAILABLE, SYNC_FAILED, BROADCASTER_UNAVAILABLE, PROOF_GENERATION_FAILED, PORT_TIMEOUT | DEPENDENCY_UNAVAILABLE | a dependency is unavailable or a port call exceeded its watchdog |
| NULLIFIER_SPENT, RETRY_NOT_EXCLUSIVE | RECONCILIATION_REQUIRED | an input is already spent, or a retry would not exclude the abandoned attempt |
| INSUFFICIENT_BALANCE, BROADCASTER_FEE_TOO_HIGH | AMOUNT_OUT_OF_BOUNDS | `INSUFFICIENT_BALANCE`: the shielded balance for a spend, the tokens of the public wallet for a deposit |
| QUOTE_EXPIRED | QUOTE_EXPIRED | intent, quote or broadcaster quote expired |
| POSEIDON_VECTOR_MISMATCH, VERIFIER_KAT_FAILED | RUNTIME_UNSUPPORTED | the Poseidon library or the injected verifier failed its known-answer test |

The recovery spend gate refuses with settlement-provider `RECOVERY_SAFEGUARD_UNMET` (recovery `reason`).
Messages are fixed text or public data. They never contain amounts, addresses, notes, nullifiers, proofs or keys.

## Payment request (`src/request`)

A seller can add a 0zk address to a signed GhostPay invoice without changing the invoice format. The request is a separate
text. It names the invoice by its digest and is signed with the key that signed the invoice.

```ts
const signed = await signRailgunRequest({ invoiceDigest, chainId, token, amount, railgunAddress, issuedAt, expiresAt }, signingKey);
const text = encodeRailgunRequest(signed);                  // the seller sends this text
const request = await decodeRailgunRequest(text);           // the payer: form, canonical text and signature
const pay = matchRequestToInvoice(request, facts, now);     // { recipient, token, amount, expiresAt }
```

- The text is the `JSON.stringify` form of the fields in a fixed order, at most 2048 bytes. Any other spelling of the same
  values is refused. The digest is `keccak256("GhostPay.RailgunRequest.v1\0" || text without the signature)`. The signature
  is `r || s` over secp256k1, with low s.
- `matchRequestToInvoice` needs a signed `fixed_token` invoice in an ERC-20 token with the same digest, signer, chain,
  token and amount. The request may not outlive the invoice. Times are unix seconds, and both expire at `expiresAt`.
  `issuedAt` may be at most 300 s ahead.
- It accepts only the object that `decodeRailgunRequest` or `signRailgunRequest` returned. After storage, decode the text
  again.
- The clock is read once per call. Nothing on the chain knows the expiry. Give the payment intent an `expiresAt` that is not
  later than the returned one, and match again with a fresh clock before `authorize` and before each wallet hand-off.
- A match means that the invoice key also signed this 0zk address. It does not say who the seller is. Someone who replaces
  both the invoice and the request is not detected.
- The seller can sign more than one request for an invoice. The app has to keep one record per invoice digest to stop a
  second payment.
- **The request text is not encrypted.** Whoever sees it learns the 0zk address, the token, the exact amount, the network,
  the times, the invoice digest and the invoice key. This also holds when the invoice link has a passphrase: that link shows
  only the chain id, the invoice key and the key derivation parameters. The address and the key also link the requests of one
  seller to each other. Show `RAILGUN_REQUEST_DISCLOSURE` before the text is copied or saved.
- `railgunRequestErrorView(error, 'payer' | 'seller')` gives the text for a refusal. It returns `null` for any other error;
  use `settlementErrorView` then.

| `RailgunRequestError.reason` | code |
|---|---|
| malformed, too-large, not-canonical, signature, invoice-mismatch, invoice-unsigned, signer-mismatch, chain-mismatch, token-mismatch, amount-mismatch, expired, not-yet-valid | INVALID_INPUT |
| amount-not-fixed, native-token | CAPABILITY_UNSUPPORTED |
| address-invalid | RECIPIENT_INVALID |

`request.vectors.json` holds SYNTHETIC valid and invalid cases for other readers of the format. To write it again, run in
`packages/settlement-railgun`: `npx vitest run src/request/request.test.ts --coverage=false -u`, then once more without `-u`.

## Privacy statements

`guarantees(op, mode)` follows the upstream design and the phase-1 local evidence. In summary:

- Shields and unshields are public: address, token, amount and time.
- A private transfer keeps amount, token and both 0zk parties off chain.
- Self-submission links the gas-paying public address to the transaction. The payee of a self-submitted private transfer
  finds the note in that transaction, so the payee can likely see the payer's public address too (R2, DOC-4).
- The RPC provider sees more than the final transaction (R2, DOC-3). Before submission it gets the gas estimate and a
  simulation of the full transaction, and reads of the merkle root and of each nullifier, all from one client. For a
  deposit or a withdrawal that includes the amount, and for a withdrawal the recipient. An RPC provider can link these
  reads to the user's IP address even when nothing is sent.
- The RPC provider, the POI node (Sepolia), the quick-sync indexer and the artifact host (Sepolia spends), the
  broadcaster and Waku peers (when relayed) see IP address and timing.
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

No hash, curve or proof code is implemented here. `THIRD_PARTY.md` lists both libraries for this package
(`node docs/tools/third-party-table.mjs --check` passes). The exception from ADR-0004 is still open: ADR-0032 is Proposed
(OD-09).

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

### Upstream verification key

The package holds the official RAILGUN 01x02 verification key (W4-GATES-1) in `src/verifier-kat.ts`, `src/fixtures/anvil-capture.json` and
`src/runtime/protocol.vectors.json`. The first one is production code, so every build that holds the provider holds the key too. The
key is also public on chain. No licence was found for the RAILGUN circuit files, so the owner has to decide whether the copies may
stay (OD-03). `remediation-w4.test.ts` fails when another file of this package holds it. zkey and wasm files are never committed.

## Not verified locally

- **Ciphertext recoverability**: the shield and commitment ciphertexts are not decrypted here (that needs viewing
  keys, and checking the blinded viewing keys would need EC arithmetic, which this package must not implement).
  Whether the recipient can find and spend a note can only be shown by a payee-side scan after inclusion. Memo and
  annotationData are bounded. `confirmed` is therefore worded as included, not delivered (W6-CRYPTO-01, R1 owner
  decision).
- **Private POI**: `verified` comes from the engine's POI balance buckets (port output). The adapter checks the
  engine's pinned list keys and refresh time but does not verify POI proofs itself. The SDK has no default POI node. One
  community node answered a status request for Sepolia on 2026-12-30; its operator and terms are not known
  (`docs/qualification/gp-railgun-01/RESEARCH.md` section 8).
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
- `remediation-w5.test.ts`: the regression tests of W5-REQUEST-4 and W5-LEADS-2, and the control V5-FIX-2.
- `remediation-w4.test.ts`: one regression test per finding of the wave 4 review.
- `integration-r1.test.ts`: the provider wired to `src/recovery` (branded backup, local fields, journal view and
  count, `recoveryBindings` round trip through `buildInventory` and `restoreRailgunWallet`, Sepolia-shaped depth),
  the reverted-replayable abandon and retry rule, and `atRest`.
- `remediation-r2.test.ts`: one regression test or more per W6 pass 2 finding id, with a seal that binds its context.
- `remediation-r3.test.ts`, here and in `src/recovery`: one regression test or more per finding of the third pass.
- `model.fuzz.test.ts`: histories of one wallet (pay, land, revert, reorganise, abandon, export, lose the journal, get it back,
  repair, restore, set up again with a creation block that is too late) over the real provider and recovery module: the known
  histories of the findings, then 600 random ones with a fixed seed. No state without a way out, nothing paid twice without a
  question, no landed payment reported as failed or forgotten, no offered abandon refused.
  `RAILGUN_MODEL_RUNS` and `RAILGUN_MODEL_SEED` search deeper.
- `request/request.test.ts` (RT-Q01 to RT-Q06, T10), `request/request.fuzz.test.ts` (RT-Q07, 13,300 seeded cases) and
  `request/view.test.ts` (texts and disclosure). They load the source of `packages/invoice-schema` by relative path to build
  real signed invoices.
- `runtime/*.test.ts`: protocol vectors, limits and fuzz cases, the client over a real `MessageChannel` with a fake worker, the chain reader and the restore port. The provider conformance suite runs over the fake worker too.
- `boundary.test.ts`: this package and `external-pools-railgun` share only two ABIs and the field size, and `src/runtime` names no DOM type.
- `fuzz.test.ts`: seeded fast-check, 13,000 generated cases.

## Two ports for RAILGUN

| | `RailgunWalletPort` ([`external-pools-railgun`](../external-pools-railgun/README.md)) | `RailgunEnginePort` (this package) |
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
[`boundary.test.ts`](src/boundary.test.ts). If the emergency exit gets a real adapter, it has to be a new set of
operations in the runtime, behind a new protocol version, and not a second host for the SDK.
